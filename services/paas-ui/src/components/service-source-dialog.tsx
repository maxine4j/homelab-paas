import { useLayoutEffect, useRef, useState } from "react";

import type { ServiceSourceDraft } from "../types.ts";
import { changeRepository, repositoryProtocol } from "./service-sources.ts";

export const ServiceSourceDialog = ({
	source,
	saving,
	onClose,
	onSave,
}: {
	source?: ServiceSourceDraft;
	saving: boolean;
	onClose: () => void;
	onSave: (draft?: ServiceSourceDraft) => Promise<boolean>;
}) => {
	const [draft, setDraft] = useState(source ?? { serviceId: "", remote: "", branch: "", descriptorPath: "" });
	const [error, setError] = useState("");
	const dialog = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		const element = dialog.current!;
		element.showModal();
		return () => element.close();
	}, []);
	const save = async (next?: ServiceSourceDraft) => {
		setError("");
		try {
			if (await onSave(next)) onClose();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "Cannot save service");
		}
	};

	return (
		<dialog
			ref={dialog}
			className='service-source-dialog'
			aria-labelledby='service-source-dialog-title'
			onCancel={(event) => {
				event.preventDefault();
				if (!saving) onClose();
			}}
		>
			<h2 id='service-source-dialog-title'>{source ? `Edit ${source.serviceId}` : "Add service"}</h2>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void save(draft);
				}}
			>
				<fieldset disabled={saving}>
					<div className='service-source-fields'>
						{(
							[
								["serviceId", "Service ID", "my-service"],
								["remote", "Repository", "https://github.com/owner/repo.git or local"],
								["branch", "Branch (optional)", "Repository HEAD"],
								["descriptorPath", "Descriptor path", "services/my-service.sd.yaml"],
							] as const
						).map(([key, label, placeholder]) => (
							<label className='config-field' key={key}>
								{label}
								<input
									value={draft[key]}
									placeholder={placeholder}
									required={key !== "branch"}
									pattern={key === "serviceId" ? "[a-z][a-z0-9]*(?:-[a-z0-9]+)*" : undefined}
									onChange={(event) => {
										const value = event.target.value;
										setDraft((current) =>
											key === "remote"
												? changeRepository(current, value)
												: { ...current, [key]: value },
										);
									}}
								/>
								{key === "descriptorPath" && draft.remote.trim() === "local" && (
									<small>Absolute path inside the control-plane container</small>
								)}
							</label>
						))}
						{repositoryProtocol(draft.remote) === "https" && (
							<div className='config-field'>
								<label className='config-field'>
									Access token (optional)
									<input
										type='password'
										autoComplete='new-password'
										value={draft.accessToken === "[redacted]" ? "" : (draft.accessToken ?? "")}
										placeholder={
											draft.accessToken === "[redacted]"
												? "Configured — enter replacement"
												: "Public repository — no token required"
										}
										onChange={(event) => setDraft({ ...draft, accessToken: event.target.value })}
									/>
								</label>
								{draft.accessToken && (
									<button
										type='button'
										onClick={() => setDraft({ ...draft, accessToken: undefined })}
									>
										Remove access token
									</button>
								)}
							</div>
						)}
						{repositoryProtocol(draft.remote) === "ssh" && (
							<label className='config-field'>
								Private key path (optional)
								<input
									value={draft.privateKeyPath ?? ""}
									placeholder='/etc/homelab-paas/keys/repo'
									onChange={(event) => setDraft({ ...draft, privateKeyPath: event.target.value })}
								/>
								<small>
									Mount the host key at this absolute path inside the control-plane container. New SSH
									host keys are trusted automatically.
								</small>
							</label>
						)}
					</div>
					{error && (
						<p className='service-source-error' role='alert'>
							{error}
						</p>
					)}
					<div className='service-source-actions'>
						{source && (
							<button
								type='button'
								className='remove-service'
								onClick={() => {
									if (window.confirm(`Remove ${source.serviceId} from the cluster configuration?`))
										void save();
								}}
							>
								Remove service
							</button>
						)}
						<button type='button' onClick={onClose}>
							Cancel
						</button>
						<button className='service-source-save' type='submit'>
							{saving ? "Saving…" : "Save service"}
						</button>
					</div>
				</fieldset>
			</form>
		</dialog>
	);
};
