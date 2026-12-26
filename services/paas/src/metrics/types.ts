export type ReconciliationOutcome = "success" | "failure";

export interface ScrapeTargetGroup {
	targets: string[];
	labels: {
		cluster: string;
		serviceId: string;
		resourceId: string;
		revision: string;
		containerId: string;
		__metrics_path__: string;
	};
}
