import type { UiAccount } from "@homelab-paas/shared-contracts";
import { browserSupportsWebAuthn, WebAuthnAbortService } from "@simplewebauthn/browser";
import { useEffect, useRef, useState } from "react";

import { createPasskey, readAccount, removeAccountPasskey, signOut } from "../auth-api.ts";

const transports: Record<string, string> = {
	internal: "Built-in",
	hybrid: "Cross-device",
	usb: "USB",
	nfc: "NFC",
	ble: "Bluetooth",
	"smart-card": "Smart card",
};

interface AccountViewProps {
	account?: UiAccount;
	loadError?: string;
	message?: { text: string; error: boolean };
	busy: boolean;
	supported: boolean;
	retry: () => void;
	add: () => void;
	remove: (id: string) => void;
	logout: () => void;
}

export const AccountView = ({
	account,
	loadError,
	message,
	busy,
	supported,
	retry,
	add,
	remove,
	logout,
}: AccountViewProps) => (
	<>
		<div className='page-heading'>
			<h1>Account</h1>
			<button type='button' onClick={logout} disabled={busy}>
				Sign out
			</button>
		</div>
		{message && <p role={message.error ? "alert" : "status"}>{message.text}</p>}
		{loadError ? (
			<div className='empty'>
				<p role='alert'>{loadError}</p>
				<button type='button' onClick={retry}>
					Retry
				</button>
			</div>
		) : !account ? (
			<p role='status'>Loading your account…</p>
		) : (
			<div className='account-settings'>
				<section className='card' aria-labelledby='profile-heading'>
					<h2 id='profile-heading'>Profile</h2>
					<dl className='summary'>
						<div>
							<dt>Username</dt>
							<dd>{account.user.username}</dd>
						</div>
						<div>
							<dt>Email</dt>
							<dd>{account.user.email}</dd>
						</div>
					</dl>
				</section>
				<section className='card' aria-labelledby='passkeys-heading'>
					<h2 id='passkeys-heading'>Passkeys</h2>
					<ul className='account-passkeys'>
						{account.passkeys.map((passkey) => {
							const added = new Date(passkey.createdAt);
							const label = passkey.transports
								.flatMap((transport) => transports[transport] ?? [])
								.join(", ");
							return (
								<li key={passkey.id}>
									<div>
										<strong>{label ? `${label} passkey` : "Passkey"}</strong>
										<span>
											Added{" "}
											<time dateTime={added.toISOString()}>{added.toLocaleDateString()}</time>
										</span>
									</div>
									<button
										type='button'
										disabled={busy || account.passkeys.length <= 1}
										onClick={() => remove(passkey.id)}
									>
										Remove passkey
									</button>
								</li>
							);
						})}
					</ul>
					{account.passkeys.length <= 1 && <p>Keep at least one passkey on your account.</p>}
					{supported ? (
						<button type='button' onClick={add} disabled={busy}>
							Add passkey
						</button>
					) : (
						<p>Use a browser that supports passkeys to add another.</p>
					)}
				</section>
			</div>
		)}
	</>
);

export const AccountPage = () => {
	const [account, setAccount] = useState<UiAccount>();
	const [loadError, setLoadError] = useState<string>();
	const [revision, setRevision] = useState(0);
	const [message, setMessage] = useState<{ text: string; error: boolean }>();
	const [busy, setBusy] = useState(false);
	const active = useRef<AbortController>(undefined);

	useEffect(() => {
		const controller = new AbortController();
		void readAccount(controller.signal).then(
			(data) => {
				if (!controller.signal.aborted) {
					setAccount(data);
					setLoadError(undefined);
				}
			},
			(error: unknown) => {
				if (!controller.signal.aborted)
					setLoadError(error instanceof Error ? error.message : "Could not load your account.");
			},
		);
		return () => controller.abort();
	}, [revision]);

	useEffect(
		() => () => {
			if (active.current) {
				active.current.abort();
				WebAuthnAbortService.cancelCeremony();
			}
		},
		[],
	);

	const refresh = () => {
		setLoadError(undefined);
		setRevision((value) => value + 1);
	};
	const run = async (pending: string, action: (signal: AbortSignal) => Promise<void>, success?: string) => {
		if (active.current) return;
		const controller = new AbortController();
		active.current = controller;
		setBusy(true);
		setMessage({ text: pending, error: false });
		try {
			await action(controller.signal);
			if (success && !controller.signal.aborted) {
				setMessage({ text: success, error: false });
				refresh();
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				setMessage({
					text: error instanceof Error ? error.message : "Could not update your account.",
					error: true,
				});
			}
		} finally {
			active.current = undefined;
			if (!controller.signal.aborted) setBusy(false);
		}
	};
	return (
		<AccountView
			account={account}
			loadError={loadError}
			message={message}
			busy={busy}
			supported={browserSupportsWebAuthn()}
			retry={refresh}
			add={() =>
				void run(
					"Waiting for your new passkey…",
					(signal) => createPasskey("/api/ui/account/passkeys", {}, signal),
					"Passkey added.",
				)
			}
			remove={(id) => {
				if (window.confirm("Remove this passkey from your account?")) {
					void run("Removing passkey…", (signal) => removeAccountPasskey(id, signal), "Passkey removed.");
				}
			}}
			logout={() =>
				void run("Signing out…", async (signal) => {
					await signOut(signal);
					location.replace("/auth/login");
				})
			}
		/>
	);
};
