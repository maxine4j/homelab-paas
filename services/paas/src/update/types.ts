export interface BootstrapSnapshot {
	readonly image: string;
	readonly bytes: Uint8Array;
}

export interface UpdateRecovery {
	priorContainerId: string;
	priorImageId: string;
	priorContainerName: string;
	bootstrapBytes: Uint8Array;
}

export const updateAttemptIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

/** Shape only. Admission must still compare the selection with trusted discovery. */
export const updateImagePattern = /^ghcr\.io\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}@)[a-z0-9_.-]+@sha256:[a-f0-9]{64}$/;
