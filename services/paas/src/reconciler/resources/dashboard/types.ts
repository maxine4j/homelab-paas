import type { DashboardResource } from "@homelab-paas/shared-contracts";

import type { GitFileSource } from "../../../git/types.ts";

export interface DashboardReconciliationRequest {
	serviceId: string;
	revision: string;
	source: GitFileSource;
	/** The whole service dashboard set keyed by resource ID; validated before any publication changes. */
	dashboards: [string, DashboardResource][];
}

/** One published dashboard file. The UID is the file name; the digest covers the exact output bytes. */
export interface DashboardPublication {
	resourceId: string;
	uid: string;
	revision: string;
	content: string;
	digest: string;
}

export interface DashboardIdentity {
	serviceId: string;
	resourceId: string;
	/** Repository-root-relative committed JSON path selecting the derived UID. */
	path: string;
	revision: string;
}

export interface IDashboardResourceReconciler {
	/** Publishes the whole service dashboard set before workload reconciliation; failures propagate for normal retry. */
	reconcile(request: DashboardReconciliationRequest): Promise<void>;
}

export interface IDashboardPublisher {
	/** Atomically writes every publication and its sidecar, then prunes obsolete files. An empty set prunes the service.
	 * Serialized with inspection and removed-service pruning; failures retain the prior publication.
	 */
	publish(serviceId: string, publications: DashboardPublication[]): Promise<void>;
	/** Removes publication directories of services absent from current configuration. */
	pruneRemoved(isConfigured: (serviceId: string) => boolean): Promise<void>;
}

export interface IDashboardInspector {
	/** Reports whether the published file and sidecar match the identity. Throws on unexpected I/O failures. */
	inspect(identity: DashboardIdentity): Promise<"current" | "missing" | "different">;
}
