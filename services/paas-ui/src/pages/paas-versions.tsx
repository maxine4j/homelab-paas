import type { UiPaasVersions } from "@homelab-paas/shared-contracts";
import { useEffect, useState } from "react";

import { fetchUi } from "../api.ts";

const statusMessages = {
	"up-to-date": "Up to date",
	"update-available": "Update available",
	"comparison-unavailable": "Version comparison is unavailable for this build.",
	"image-unpublished": "Release image is awaiting publication.",
	"no-releases": "No stable releases found.",
	"discovery-failed": "Version discovery failed.",
} satisfies Record<UiPaasVersions["status"], string>;

export const PaasVersions = () => {
	const [request, setRequest] = useState(0);
	const [result, setResult] = useState<{ request: number; data?: UiPaasVersions; error?: string }>();
	useEffect(() => {
		const controller = new AbortController();
		void fetchUi<UiPaasVersions>("/cluster/versions", controller.signal).then(
			(data) => {
				if (!controller.signal.aborted) setResult({ request, data });
			},
			(error: unknown) => {
				if (!controller.signal.aborted)
					setResult({ request, error: error instanceof Error ? error.message : "Try refreshing again." });
			},
		);
		return () => controller.abort();
	}, [request]);

	const pending = result?.request !== request;
	const data = result?.data;
	return (
		<section className='card' aria-labelledby='paas-versions-heading'>
			<div className='page-heading'>
				<h2 id='paas-versions-heading'>PaaS versions</h2>
				<button type='button' disabled={pending} onClick={() => setRequest((current) => current + 1)}>
					Refresh
				</button>
			</div>
			{data && (
				<dl className='summary'>
					<div>
						<dt>Installed version</dt>
						<dd>
							{data.installed.version
								?? (data.installed.revision
									? `Build ${data.installed.revision.slice(0, 12)}`
									: "Unknown")}
						</dd>
					</div>
					{!pending && "candidate" in data && (
						<div>
							<dt>Latest published version</dt>
							<dd>{data.candidate.version}</dd>
							{data.candidate.release && (
								<dd>
									<a href={data.candidate.release.url} target='_blank' rel='noreferrer'>
										{data.candidate.release.title}
									</a>
								</dd>
							)}
						</div>
					)}
				</dl>
			)}
			{pending ? (
				<p role='status'>Checking for releases…</p>
			) : result?.error ? (
				<p role='alert'>Version discovery failed. {result.error}</p>
			) : data?.status === "discovery-failed" ? (
				<p role='alert'>
					{statusMessages[data.status]} {data.message}
				</p>
			) : (
				data && (
					<div role='status'>
						<p>{statusMessages[data.status]}</p>
						{"unpublishedVersion" in data && data.unpublishedVersion && (
							<p>{data.unpublishedVersion} has no published image yet.</p>
						)}
					</div>
				)
			)}
		</section>
	);
};
