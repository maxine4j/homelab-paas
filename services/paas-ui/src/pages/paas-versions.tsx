import type { UiPaasUpdateAttempt, UiPaasVersions } from "@homelab-paas/shared-contracts";

import { usePaasUpdate } from "../hooks/use-paas-update.ts";

const statusMessages = {
	"up-to-date": "Up to date",
	"update-available": "Update available",
	"comparison-unavailable": "Version comparison is unavailable for this build.",
	"image-unpublished": "Release image is awaiting publication.",
	"no-releases": "No stable releases found.",
	"discovery-failed": "Version discovery failed.",
} satisfies Record<UiPaasVersions["status"], string>;

const phaseMessages = {
	preparing: "Preparing update",
	pulling: "Pulling release image",
	replacing: "Replacing control plane",
	"checking-health": "Checking Docker health",
	"rolling-back": "Restoring previous control plane",
	succeeded: "Update succeeded. The replacement passed Docker health.",
	failed: "Update failed before replacement.",
	"rolled-back": "Automatic rollback restored the previous control plane.",
	"rollback-failed": "Automatic rollback failed. Host recovery is required.",
} satisfies Record<UiPaasUpdateAttempt["phase"], string>;

export const PaasUpdateAttempt = ({ attempt }: { attempt: UiPaasUpdateAttempt }) => (
	<dl className='summary update-attempt'>
		<div>
			<dt>Operation ID</dt>
			<dd>
				<code>{attempt.attemptId}</code>
			</dd>
		</div>
		<div>
			<dt>Target</dt>
			<dd>{attempt.targetVersion ?? attempt.image.split("@").at(-1)}</dd>
		</div>
		<div>
			<dt>Last updated</dt>
			<dd>
				<time dateTime={attempt.updatedAt}>{new Date(attempt.updatedAt).toLocaleString()}</time>
			</dd>
		</div>
		<div>
			<dt>Phase</dt>
			<dd>{phaseMessages[attempt.phase]}</dd>
			{attempt.failureCode && (
				<dd>
					{attempt.failureCode === "health-timeout"
						? "The replacement missed its 60-second Docker health deadline."
						: attempt.failureCode}
				</dd>
			)}
		</div>
	</dl>
);

export const PaasVersions = () => {
	const update = usePaasUpdate();
	const { versions: data, history, loading: pending, acceptedId, track } = update;
	const accepted =
		acceptedId === history?.latest?.attemptId || history?.recent.some(({ attemptId }) => attemptId === acceptedId);
	return (
		<section className='card paas-versions' aria-labelledby='paas-versions-heading'>
			<div className='page-heading'>
				<h2 id='paas-versions-heading'>PaaS versions</h2>
				<button
					type='button'
					disabled={pending || update.submitting || update.checkingAdmission || update.savingTrack}
					onClick={update.refresh}
				>
					Refresh
				</button>
			</div>
			{data?.status === "update-available" && (
				<div className='paas-update-banner'>
					<div role='status'>
						<h3>Update available</h3>
						<p>New ingress requests may briefly fail while the control plane restarts.</p>
					</div>
					<button
						className='paas-update-action'
						type='button'
						disabled={!update.canSubmit}
						onClick={() => update.submit(data.candidate.image)}
					>
						Update now
					</button>
				</div>
			)}
			<label className='paas-release-track'>
				Release track
				<select
					value={track}
					disabled={!update.canSelectTrack}
					onChange={(event) =>
						update.selectTrack(event.currentTarget.value === "latest" ? "latest" : "stable")
					}
				>
					<option value='stable'>Stable</option>
					<option value='latest'>Latest</option>
				</select>
			</label>
			{update.savingTrack && <p role='status'>Saving release track…</p>}
			{update.trackError && <p role='alert'>{update.trackError}</p>}
			{data && (
				<dl className='summary'>
					<div>
						<dt>Installed version</dt>
						<dd>
							{data.installed.version
								?? (data.installed.revision
									? `Build ${track === "latest" ? data.installed.revision : data.installed.revision.slice(0, 12)}`
									: "Unknown")}
						</dd>
						{track === "latest" && data.installed.version && data.installed.revision && (
							<dd>
								<code>{data.installed.revision}</code>
							</dd>
						)}
						{update.unverified && <dd>Running version unverified</dd>}
					</div>
					{"candidate" in data && (
						<div>
							<dt>{track === "latest" ? "Latest published commit" : "Latest published version"}</dt>
							<dd>
								{track === "latest" ? <code>{data.candidate.version}</code> : data.candidate.version}
							</dd>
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
				<p role='status'>{track === "latest" ? "Checking main builds…" : "Checking for releases…"}</p>
			) : update.versionError ? (
				<p role='alert'>Version discovery failed. {update.versionError}</p>
			) : data?.status === "discovery-failed" ? (
				<p role='alert'>
					{statusMessages[data.status]} {data.message}
				</p>
			) : (
				data && (
					<div role='status'>
						{data.status !== "update-available" && (
							<p>
								{track === "latest" && data.status === "no-releases"
									? "No recent commits found on main."
									: statusMessages[data.status]}
							</p>
						)}
						{"unpublishedVersion" in data && data.unpublishedVersion && (
							<p>{data.unpublishedVersion} has no published image yet.</p>
						)}
					</div>
				)
			)}
			{history && (
				<>
					{history.admission === "recovery-required" && (
						<p role='alert'>Updates are blocked until host recovery is complete.</p>
					)}
					{history.admission === "active"
						&& history.attemptId
						&& history.attemptId !== history.latest?.attemptId && (
							<p role='status'>
								Preparing operation <code>{history.attemptId}</code>.
							</p>
						)}
				</>
			)}
			{update.reconnecting && (
				<p role='status'>
					Reconnecting to the control plane. If management stays unavailable, check the control-plane and
					updater logs on the host and follow the cluster recovery procedure.
				</p>
			)}
			{update.updateMessage && <p role='status'>{update.updateMessage}</p>}
			{acceptedId && !accepted && (
				<p role='status'>
					{history?.admission === "idle" && !update.unverified ? (
						<>
							Operation <code>{acceptedId}</code> is outside the available update history.
						</>
					) : (
						<>
							Checking saved status for operation <code>{acceptedId}</code>.
						</>
					)}
				</p>
			)}
			{history?.latest && (
				<section aria-labelledby='latest-update-heading'>
					<h3 id='latest-update-heading'>Latest update</h3>
					<PaasUpdateAttempt attempt={history.latest} />
				</section>
			)}
			{history && history.recent.length > 0 && (
				<section aria-labelledby='recent-update-heading'>
					<h3 id='recent-update-heading'>Recent updates</h3>
					{history.recent.map((attempt) => (
						<PaasUpdateAttempt key={attempt.attemptId} attempt={attempt} />
					))}
				</section>
			)}
		</section>
	);
};
