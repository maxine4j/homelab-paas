import type { UiAuthSettings } from "@homelab-paas/shared-contracts";
import { browserSupportsWebAuthn, startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import { useEffect, useRef, useState } from "react";

import { beginPasskeyEnrollment, fetchAuthSettings, finishPasskeyEnrollment } from "../api.ts";

type EnrollmentResult = { state: "pending" | "success" } | { state: "error"; message: string };
type LoadState = "pending" | "failed" | "ready";

const transportLabels: Readonly<Record<string, string>> = {
	internal: "Built-in",
	hybrid: "Cross-device",
	usb: "USB",
	nfc: "NFC",
	ble: "Bluetooth",
	"smart-card": "Smart card",
};

export const enrollPasskey = async (
	signal: AbortSignal,
	request: typeof fetch = fetch,
	prompt: typeof startRegistration = startRegistration,
): Promise<void> => {
	const optionsJSON = await beginPasskeyEnrollment(signal, request);
	signal.throwIfAborted();
	const credential = await prompt({ optionsJSON }).catch((error: unknown) => {
		const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
		if (cause instanceof Error && (cause.name === "NotAllowedError" || cause.name === "AbortError")) {
			throw new Error("Passkey creation was cancelled. Try again.");
		}
		throw new Error("Could not create a passkey. Try again or use a different authenticator.");
	});
	signal.throwIfAborted();
	await finishPasskeyEnrollment(credential, signal, request);
};

export const AuthSettingsView = ({
	settings,
	load,
	supported,
	result,
	create,
	retry,
}: {
	settings?: UiAuthSettings;
	load: LoadState;
	supported: boolean;
	result?: EnrollmentResult;
	create: () => void;
	retry: () => void;
}) => {
	const enrollment = settings?.enrollment;
	return (
		<div className='auth-settings'>
			<section aria-labelledby='github-account-heading' className='card'>
				<h2 id='github-account-heading'>GitHub account</h2>
				{settings?.githubUsername ? (
					<a href={`https://github.com/${encodeURIComponent(settings.githubUsername)}`}>
						{`@${settings.githubUsername}`}
					</a>
				) : settings ? (
					<p>No GitHub account in this session.</p>
				) : undefined}
			</section>
			<section aria-labelledby='passkey-settings-heading' className='card'>
				<h2 id='passkey-settings-heading'>Passkeys</h2>
				{settings
					&& (!settings.passkeys ? (
						<p>Passkey list is unavailable.</p>
					) : settings.passkeys.length === 0 ? (
						<p>No passkeys registered.</p>
					) : (
						<ul>
							{settings.passkeys.map(({ transports }, index) => {
								const label = `Passkey ${index + 1}`;
								const details = transports
									.flatMap((transport) => transportLabels[transport] ?? [])
									.join(", ");
								return <li key={label}>{details ? `${label} (${details})` : label}</li>;
							})}
						</ul>
					))}
				{load === "failed" ? (
					<>
						<p role='alert'>Could not load account and passkey settings.</p>
						<button type='button' onClick={retry}>
							Retry
						</button>
					</>
				) : load === "pending" ? (
					<p role='status'>Loading account and passkey settings…</p>
				) : enrollment?.state === "unavailable" ? (
					<p>Passkey enrollment is unavailable on this cluster.</p>
				) : enrollment?.state === "github-required" ? (
					<>
						<p>You’re already signed in. GitHub authorization is required to add a passkey.</p>
						<a href={enrollment.githubLoginUrl}>Sign in with GitHub</a>
					</>
				) : (
					enrollment?.state === "ready"
					&& (!supported ? (
						<p>Use a browser that supports passkeys to enroll.</p>
					) : (
						<>
							<button type='button' onClick={create} disabled={result?.state === "pending"}>
								Create passkey
							</button>
							{result?.state === "pending" && <p role='status'>Creating passkey…</p>}
							{result?.state === "error" && <p role='alert'>{result.message}</p>}
						</>
					))
				)}
				{result?.state === "success" && <p role='status'>Passkey created.</p>}
			</section>
		</div>
	);
};

export const AuthSettings = () => {
	const [settings, setSettings] = useState<UiAuthSettings>();
	const [load, setLoad] = useState<LoadState>("pending");
	const [revision, setRevision] = useState(0);
	const [result, setResult] = useState<EnrollmentResult>();
	const pending = useRef<AbortController>(undefined);
	const supported = browserSupportsWebAuthn();

	useEffect(() => {
		const abort = new AbortController();
		void fetchAuthSettings(abort.signal).then(
			(latest) => {
				if (abort.signal.aborted) return;
				setSettings(latest);
				setLoad("ready");
			},
			() => {
				if (!abort.signal.aborted) setLoad("failed");
			},
		);
		return () => abort.abort();
	}, [revision]);

	useEffect(
		() => () => {
			if (!pending.current) return;
			pending.current.abort();
			WebAuthnAbortService.cancelCeremony();
		},
		[],
	);

	const refresh = () => {
		setLoad("pending");
		setRevision((value) => value + 1);
	};

	const create = async () => {
		if (pending.current || load !== "ready" || settings?.enrollment.state !== "ready" || !supported) return;
		const abort = new AbortController();
		pending.current = abort;
		setResult({ state: "pending" });
		try {
			await enrollPasskey(abort.signal);
			if (!abort.signal.aborted) {
				setResult({ state: "success" });
				refresh();
			}
		} catch (error) {
			if (!abort.signal.aborted) {
				setResult({
					state: "error",
					message: error instanceof Error ? error.message : "Could not create a passkey. Try again.",
				});
			}
		} finally {
			pending.current = undefined;
		}
	};

	return (
		<AuthSettingsView
			settings={settings}
			load={load}
			supported={supported}
			result={result}
			create={create}
			retry={refresh}
		/>
	);
};
