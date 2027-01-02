import type { UiIngressDnsStatus } from "@homelab-paas/shared-contracts";

import { createLogger } from "../../util/logger.ts";
import type { ISleep } from "../../util/sleep.ts";
import { DnsProviderError, type IIngressDnsClient } from "./digitalocean-ingress-dns-client.ts";
import { DnsZone, type IDnsZone } from "./dns-zone.ts";
import type { IIngressDnsStore } from "./ingress-dns-store.ts";
import { inZone, isTailnetAddress } from "./record-schema.ts";
import type {
	DnsAction,
	DnsMutation,
	DnsOwner,
	DnsState,
	DnsTuple,
	ExactRecord,
	IngressDnsIntent,
	IngressDnsSnapshot,
	Ownership,
	ZoneRecord,
} from "./types.ts";

interface RetryBounds {
	retryBackoffSeconds: number;
	maxRetryBackoffSeconds: number;
}

class DnsConflict extends Error {}

const tuple = ({ type, data, ttl }: DnsTuple): DnsTuple => ({ type, data, ttl });
const sameTuple = (a: DnsTuple, b: DnsTuple): boolean => a.type === b.type && a.data === b.data && a.ttl === b.ttl;
const sameRecords = (a: ExactRecord[], b: ExactRecord[]): boolean =>
	a.length === b.length && a.every((record) => b.some((other) => record.id === other.id && sameTuple(record, other)));
const zoneFor = (zones: string[], name: string): string | undefined => zones.find((zone) => inZone(name, zone));

export interface IIngressDnsReconciler {
	trigger(): void;
	/** Waits for active and queued passes, excluding scheduled retry delays. */
	settle(): Promise<void>;
	stop(): Promise<void>;
}

export class IngressDnsReconciler implements IIngressDnsReconciler {
	private readonly log = createLogger(IngressDnsReconciler.name);
	private readonly cancellation = new AbortController();
	private generation = 0;
	private queued = false;
	private running: Promise<void> | undefined;
	private timer: AbortController | undefined;
	private failures = 0;
	private providerDelay = 0;
	private readonly observed = new Map<string, UiIngressDnsStatus>();
	private observation: { generation: number; current: () => boolean } | undefined;
	private unavailable: UiIngressDnsStatus["code"] = "unknown";

	constructor(
		private readonly client: IIngressDnsClient,
		private readonly store: IIngressDnsStore,
		private readonly snapshot: () => Promise<IngressDnsSnapshot | undefined>,
		private readonly retry: () => RetryBounds,
		private readonly sleep: ISleep,
		private readonly runTask: (work: () => Promise<boolean>) => Promise<boolean> = (work) => work(),
	) {}

	getStatus(hostname: string): UiIngressDnsStatus {
		if (this.observation?.generation !== this.generation || !this.observation.current())
			return { code: "waiting-for-route", hostname };
		return this.observed.get(hostname) ?? { code: this.unavailable, hostname };
	}

	trigger(): void {
		if (this.cancellation.signal.aborted) return;
		this.generation++;
		this.queued = true;
		if (!this.timer) this.start();
	}

	async stop(): Promise<void> {
		this.cancellation.abort();
		this.timer?.abort();
		await this.running;
	}

	async settle(): Promise<void> {
		while (this.running) await this.running;
	}

	private start(): void {
		if (this.running || !this.queued || this.cancellation.signal.aborted) return;
		this.queued = false;
		const generation = this.generation;
		this.running = this.runTask(() => this.run(generation))
			.then((retry) => {
				if (this.cancellation.signal.aborted) return;
				if (retry) this.schedule();
				else this.failures = 0;
			})
			.finally(() => {
				this.running = undefined;
				if (!this.timer) this.start();
			});
	}

	private schedule(): void {
		const bounds = this.retry();
		const delay = Math.max(
			this.providerDelay,
			1000
				* Math.min(
					bounds.maxRetryBackoffSeconds,
					bounds.retryBackoffSeconds * 2 ** Math.min(this.failures++, 52),
				),
		);
		const timer = new AbortController();
		this.timer = timer;
		void this.wait(delay, timer.signal).then(
			() => {
				if (timer.signal.aborted) return;
				this.timer = undefined;
				this.trigger();
			},
			() => {
				if (this.timer === timer) this.timer = undefined;
			},
		);
	}

	private async wait(delay: number, signal: AbortSignal): Promise<void> {
		const maxTimerDelay = 2 ** 31 - 1;
		while (delay > maxTimerDelay) {
			await this.sleep(maxTimerDelay, signal);
			delay -= maxTimerDelay;
		}
		await this.sleep(delay, signal);
	}

	private async run(generation: number): Promise<boolean> {
		this.providerDelay = 0;
		try {
			const snapshot = await this.snapshot();
			if (!snapshot) return true;
			const { intent } = snapshot;
			const current = () =>
				!this.cancellation.signal.aborted && generation === this.generation && snapshot.isCurrent();
			this.observation = { generation, current };
			this.observed.clear();
			this.unavailable = "unknown";
			const state = await this.store.read();
			const actions = (await this.store.readActions()).filter(({ id }) => !Object.hasOwn(state.actions, id));
			const names = new Set([
				...intent.managedNames,
				...state.owners.filter(({ held }) => !held).map(({ name }) => name),
			]);
			if (!current()) return generation === this.generation;
			for (const name of names) {
				if (intent.target(name) !== "hold") continue;
				const waitingForPublicAddress = intent.publicDiscoveryPending && intent.publicNames.has(name);
				this.observed.set(name, {
					code: waitingForPublicAddress ? "provider-retry" : "waiting-for-route",
					hostname: name,
				});
				const own = state.owners.find((entry) => entry.name === name);
				if (!own?.held)
					this.log.info(
						{
							targetHost: name,
							zone: own?.zone,
							reason: waitingForPublicAddress
								? "awaiting verified public ingress address"
								: "awaiting ingress or gateway confirmation",
							action: "retry",
						},
						"Ingress DNS work pending",
					);
				names.delete(name);
			}
			let retry = intent.publicDiscoveryPending === true;
			if (!actions.length && !names.size) return retry;
			const zones = (await this.client.zones(this.cancellation.signal)).sort((a, b) => b.length - a.length);
			for (const action of actions) {
				if (!current() || this.providerDelay) break;
				try {
					await this.applyAction(action, state, intent, zones, current);
					names.add(action.name);
				} catch (error) {
					retry = this.report(error, action) || retry;
				}
			}
			for (const name of names) {
				if (!current() || this.providerDelay) break;
				const entry = state.owners.find((owner) => owner.name === name);
				const target = intent.target(name);
				if (entry?.held) {
					this.observed.set(name, { code: "manual", hostname: name });
					continue;
				}
				if (target === "hold" || (!entry && !Array.isArray(target))) continue;
				const zone = zoneFor(zones, name);
				try {
					if (!zone || (entry && zone !== entry.zone))
						throw new DnsConflict("Managed zone missing or changed");
					await this.reconcileName({ zone, name }, entry, target, state, intent, zones, current);
					if (current()) this.observed.set(name, { code: "verified", hostname: name });
				} catch (error) {
					retry = this.report(error, { zone: entry?.zone ?? zone, name }) || retry;
				}
			}
			return retry || (generation === this.generation && !snapshot.isCurrent());
		} catch (error) {
			return this.report(error);
		}
	}

	private async applyAction(
		action: DnsAction,
		state: DnsState,
		intent: IngressDnsIntent,
		zones: string[],
		current: () => boolean,
	): Promise<void> {
		const { id, name, zone, expected } = action;
		const entry = state.owners.find((owner) => owner.name === name);
		const activeZone = zoneFor(zones, name);
		const canHandoff = action.action === "handoff" && entry?.zone === zone && zones.includes(zone);
		const canResume = action.action === "resume" && entry?.held && activeZone === zone;
		let outcome: DnsState["actions"][string] = "ineligible";
		let replacement: Ownership | undefined;
		if (canResume || ((!entry || zone === entry.zone) && (activeZone === zone || canHandoff))) {
			const authority = await this.readZone(zone);
			const actual = authority.exact(name);
			if (!sameRecords(expected, actual)) outcome = "stale";
			else if (action.action === "resume" && entry?.held) {
				// Fresh reconciliation still rejects edits to tuples or replacement IDs.
				if (entry.zone === zone) replacement = { ...entry, held: false };
				outcome = "applied";
			} else if (action.action === "handoff" && (entry || intent.managedNames.has(name))) {
				replacement = { ...(entry ?? { zone, name, records: [], baseline: [] }), held: true };
				outcome = "applied";
			} else if (action.action === "adopt" && !entry?.held && (entry || intent.managedNames.has(name))) {
				await this.checkDelegation(name, zones, zone, authority);
				const target = intent.target(name);
				const publicRecords = actual.filter(
					(record) =>
						!isTailnetAddress(record)
						&& (intent.publicNames.has(name)
							|| !Array.isArray(target)
							|| !target.some((wanted) => record.type === wanted.type && record.data === wanted.data)),
				);
				if (action.publicBaseline !== true || publicRecords.length === actual.length) {
					replacement = {
						name,
						zone,
						records: actual,
						baseline:
							(action.publicBaseline ?? !entry) ? publicRecords.map(tuple) : (entry?.baseline ?? []),
						held: false,
					};
					outcome = "applied";
				}
			}
		}
		if (!current()) return;
		const next = {
			...state,
			owners:
				outcome === "applied"
					? [...state.owners.filter((owner) => owner.name !== name), ...(replacement ? [replacement] : [])]
					: state.owners,
			actions: { ...state.actions, [id]: outcome },
		};
		await this.store.save(next);
		Object.assign(state, next);
		if (outcome !== "applied") {
			this.log.warn({ zone, targetHost: name, requestId: id, reason: outcome }, "Ingress DNS action declined");
		} else {
			this.log.info(
				{ zone, targetHost: name, requestId: id, action: action.action },
				"Ingress DNS action applied",
			);
		}
	}

	private async reconcileName(
		owner: DnsOwner,
		entry: Ownership | undefined,
		target: "internet" | "withdrawn" | DnsTuple[],
		state: DnsState,
		intent: IngressDnsIntent,
		zones: string[],
		current: () => boolean,
	): Promise<void> {
		const { zone, name } = owner;
		const owned = entry ? structuredClone(entry) : { ...owner, records: [], baseline: [], held: false };
		const desired = Array.isArray(target) ? target : owned.baseline;
		const publishPublic = target === "internet" || (Array.isArray(target) && intent.publicNames.has(name));
		let acknowledged = false;
		while (current()) {
			const authority = await this.readZone(zone);
			await this.checkDelegation(name, zones, zone, authority);
			const actual = authority.exact(name);
			if (!entry && !acknowledged && intent.autoAdopt && intent.managedNames.has(name) && actual.length) {
				if (!current()) return;
				owned.records = actual;
				owned.baseline = actual.filter((record) => !isTailnetAddress(record)).map(tuple);
				await this.saveEntry(state, owned);
				acknowledged = true;
			}
			if (acknowledged && !sameRecords(actual, owned.records))
				throw new DnsProviderError("Acknowledged mutation is not yet visible in DigitalOcean inventory");
			if (owned.pending) await this.recover(state, owned, actual);
			if (
				actual.some(
					(record) => !owned.records.some((known) => record.id === known.id && sameTuple(record, known)),
				)
			)
				throw new DnsConflict("Unowned exact record, replacement ID, or edited tuple");
			const changes = this.changes(actual, desired);
			if (changes.length && desired.some(({ type }) => type === "CNAME") && !authority.cnameAllowed(name))
				throw new DnsConflict(
					"Operator records or an apex prevent a CNAME; configure an IP address for an apex or hand off",
				);
			const final = changes.length ? authority.project(name, changes) : authority;
			const read = this.zoneReader(zone, authority);
			if (publishPublic) {
				const answers = await this.answers(name, zones, read, { zone, authority: final });
				const last = answers.at(-1);
				if (!last || answers.some(isTailnetAddress) || (last.type === "CNAME" && zoneFor(zones, last.data)))
					throw new DnsConflict(
						"Public DNS is missing or points to Tailscale; check the public target or hand off",
					);
			}
			const change = changes.at(0);
			if (!change) {
				if (!Array.isArray(target) && current()) await this.saveEntry(state, owned, true);
				return;
			}
			const publicNamesToPreserve = [...intent.publicNames].filter((publicName) => {
				if (publishPublic && publicName === name) return false;
				// Creating an exact public name can shadow wildcard answers at its parents or descendants.
				// The same pass publishes exact answers for confirmed public names without an owner hold.
				return (
					!publishPublic
					|| !Array.isArray(target)
					|| !intent.managedNames.has(publicName)
					|| zoneFor(zones, publicName) !== zone
					|| authority.exact(publicName).length > 0
					|| state.owners.some(({ name, held }) => name === publicName && held)
				);
			});
			await this.preflight(owner, changes, authority, publicNamesToPreserve, zones, read);
			if (!current()) return;
			owned.records = actual;
			owned.pending = change;
			await this.saveEntry(state, owned);
			if (!current()) {
				delete owned.pending;
				await this.saveEntry(state, owned);
				return;
			}
			let receipt: ExactRecord | undefined;
			try {
				receipt = await this.client.mutate(owner, change);
			} catch (error) {
				if (error instanceof DnsProviderError && error.rejected) {
					delete owned.pending;
					await this.saveEntry(state, owned);
				}
				throw error;
			}
			if (receipt && change.kind === "create" && owned.records.some(({ id }) => id === receipt.id))
				throw new DnsProviderError("DigitalOcean returned an existing record ID for a create");
			if (change.kind === "create" && !receipt) throw new DnsProviderError("DNS create receipt missing");
			owned.records = this.after(owned.records, change, receipt);
			delete owned.pending;
			await this.saveEntry(state, owned);
			acknowledged = true;
		}
	}

	private async recover(state: DnsState, owned: Ownership, actual: ExactRecord[]): Promise<void> {
		const pending = owned.pending!;
		if (pending.kind === "create")
			throw new DnsConflict("Unacknowledged create; verify provider state and explicitly adopt");
		const before = owned.records;
		const after = this.after(
			before,
			pending,
			pending.kind === "update" ? { id: pending.id, ...pending.after } : undefined,
		);
		if (!sameRecords(actual, before) && !sameRecords(actual, after))
			throw new DnsConflict("Pending change differs from both the recorded before and after states");
		owned.records = actual;
		delete owned.pending;
		await this.saveEntry(state, owned);
	}

	private after(records: ExactRecord[], change: DnsMutation, receipt?: ExactRecord): ExactRecord[] {
		const surviving = change.kind === "create" ? records : records.filter(({ id }) => id !== change.id);
		return receipt ? [...surviving, receipt] : surviving;
	}

	private changes(actual: ExactRecord[], desired: DnsTuple[]): DnsMutation[] {
		const remaining = [...actual];
		const missing = desired.filter((wanted) => {
			const index = remaining.findIndex((record) => sameTuple(record, wanted));
			if (index < 0) return true;
			remaining.splice(index, 1);
			return false;
		});
		const exclusive =
			missing.some(({ type }) => type === "CNAME") !== remaining.some(({ type }) => type === "CNAME");
		if (exclusive && remaining.length)
			return [
				...remaining.map(({ id }): DnsMutation => ({ kind: "delete", id })),
				...missing.map((after): DnsMutation => ({ kind: "create", after })),
			];
		const writes = missing.map((after): DnsMutation => {
			const index = remaining.findIndex(({ type }) => type === after.type);
			if (index < 0) return { kind: "create", after };
			return { kind: "update", id: remaining.splice(index, 1).at(0)!.id, after };
		});
		return [...writes, ...remaining.map(({ id }): DnsMutation => ({ kind: "delete", id }))];
	}

	private async preflight(
		{ zone, name }: DnsOwner,
		changes: DnsMutation[],
		authority: IDnsZone,
		publicNames: readonly string[],
		zones: string[],
		read: (zone: string) => Promise<IDnsZone>,
	): Promise<void> {
		const projections = changes.map((_, index) => authority.project(name, changes.slice(0, index + 1)));
		for (const publicName of publicNames) {
			const current = await this.answers(publicName, zones, read);
			const signature = this.answerSignature(current);
			for (const projected of projections) {
				const after = await this.answers(publicName, zones, read, { zone, authority: projected });
				if (this.answerSignature(after) !== signature) {
					throw new DnsConflict(
						`Public DNS would change for ${publicName}; supply public exact records or a per-service wildcard`,
					);
				}
			}
		}
	}

	private answerSignature(records: ZoneRecord[]): string {
		return JSON.stringify(records.map(({ type, data, ttl }) => JSON.stringify([type, data, ttl])).sort());
	}

	private async answers(
		name: string,
		zones: string[],
		read: (zone: string) => Promise<IDnsZone>,
		override?: { zone: string; authority: IDnsZone },
	): Promise<ZoneRecord[]> {
		const answers: ZoneRecord[] = [];
		const seen = new Set<string>();
		let current: string | undefined = name;
		while (current) {
			if (seen.has(current) || seen.size === 16)
				throw new DnsConflict("Public CNAME chain could not be verified");
			seen.add(current);
			const zone = zoneFor(zones, current);
			if (!zone) break;
			const authority = override?.zone === zone ? override.authority : await read(zone);
			if (authority.delegation(current)) break;
			const records = authority.answers(current);
			answers.push(...records);
			current = records.find(({ type }) => type === "CNAME")?.data;
		}
		return answers;
	}

	private async checkDelegation(name: string, zones: string[], zone: string, authority: IDnsZone): Promise<void> {
		if (authority.delegation(name)) throw new DnsConflict("Name falls under an unmanaged delegation");
		let child = zone;
		for (const parent of zones.filter((candidate) => candidate !== zone && inZone(zone, candidate))) {
			const boundary = (await this.readZone(parent)).delegation(child);
			if (boundary && boundary !== child)
				throw new DnsConflict("Managed zone lies below an unmanaged delegation");
			child = parent;
		}
	}

	private zoneReader(zone: string, authority: IDnsZone): (zone: string) => Promise<IDnsZone> {
		const cache = new Map([[zone, Promise.resolve(authority)]]);
		return (name) => {
			const read = cache.get(name) ?? this.readZone(name);
			cache.set(name, read);
			return read;
		};
	}

	private async readZone(zone: string): Promise<IDnsZone> {
		return new DnsZone(zone, await this.client.records(zone, this.cancellation.signal));
	}

	private async saveEntry(state: DnsState, entry: Ownership, remove = false): Promise<void> {
		const owners = [
			...state.owners.filter(({ name }) => name !== entry.name),
			...(remove ? [] : [structuredClone(entry)]),
		];
		await this.store.save({ ...state, owners });
		state.owners = owners;
	}

	private report(error: unknown, owner?: { zone?: string; name: string }): boolean {
		if (this.cancellation.signal.aborted) return false;
		const conflict = error instanceof DnsConflict;
		const code = conflict ? "ownership-conflict" : error instanceof DnsProviderError ? "provider-retry" : "unknown";
		if (owner) this.observed.set(owner.name, { code, hostname: owner.name });
		else this.unavailable = code;
		if (error instanceof DnsProviderError) this.providerDelay = Math.max(this.providerDelay, error.retryAfterMs);
		const reason = conflict
			? error.message
			: code === "provider-retry"
				? "DNS provider request unavailable"
				: "DNS state or snapshot unavailable";
		this.log.warn(
			{
				targetHost: owner?.name,
				zone: owner?.zone,
				reason,
				action: conflict ? "operator" : "retry",
				retryAfterMs: this.providerDelay || undefined,
			},
			"Ingress DNS work pending",
		);
		return !conflict;
	}
}
