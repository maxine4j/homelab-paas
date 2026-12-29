import type { UiPasskeyEligibility } from "@homelab-paas/shared-contracts";
import { browserSupportsWebAuthn, startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import { useEffect, useRef, useState } from "react";

import { beginPasskeyEnrollment, fetchPasskeyEligibility, finishPasskeyEnrollment } from "../api.ts";

type EnrollmentResult = { state: "pending" | "success" } | { state: "error"; message: string };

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
	eligibility,
	loadError,
	supported,
	result,
	create,
	retry,
}: {
	eligibility?: UiPasskeyEligibility;
	loadError?: boolean;
	supported: boolean;
	result?: EnrollmentResult;
	create: () => void;
	retry: () => void;
}) => (
	<section aria-labelledby='passkey-settings-heading' className='card'>
		<h2 id='passkey-settings-heading'>Passkeys</h2>
		{loadError ? (
			<>
				<p role='alert'>Could not load passkey settings.</p>
				<button type='button' onClick={retry}>
					Retry
				</button>
			</>
		) : !eligibility ? (
			<p role='status'>Loading passkey settings…</p>
		) : eligibility.state === "unavailable" ? (
			<p>Passkey enrollment is unavailable on this cluster.</p>
		) : eligibility.state === "github-required" ? (
			<p>
				<a href={eligibility.githubLoginUrl}>Sign in with GitHub</a> to create a passkey.
			</p>
		) : !supported ? (
			<p>Use a browser that supports passkeys to enroll.</p>
		) : (
			<>
				<button type='button' onClick={create} disabled={result?.state === "pending"}>
					Create passkey
				</button>
				{result?.state === "pending" && <p role='status'>Creating passkey…</p>}
				{result?.state === "success" && <p role='status'>Passkey created.</p>}
				{result?.state === "error" && <p role='alert'>{result.message}</p>}
			</>
		)}
	</section>
);

export const AuthSettings = () => {
	const [eligibility, setEligibility] = useState<UiPasskeyEligibility>();
	const [loadError, setLoadError] = useState(false);
	const [revision, setRevision] = useState(0);
	const [result, setResult] = useState<EnrollmentResult>();
	const pending = useRef<AbortController>(undefined);
	const supported = browserSupportsWebAuthn();

	useEffect(() => {
		const abort = new AbortController();
		void fetchPasskeyEligibility(abort.signal).then(
			(latest) => {
				if (!abort.signal.aborted) setEligibility(latest);
			},
			() => {
				if (!abort.signal.aborted) setLoadError(true);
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

	const create = async () => {
		if (pending.current || eligibility?.state !== "ready" || !supported) return;
		const abort = new AbortController();
		pending.current = abort;
		setResult({ state: "pending" });
		try {
			await enrollPasskey(abort.signal);
			if (!abort.signal.aborted) setResult({ state: "success" });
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
			eligibility={eligibility}
			loadError={loadError}
			supported={supported}
			result={result}
			create={create}
			retry={() => {
				setLoadError(false);
				setRevision((value) => value + 1);
			}}
		/>
	);
};
