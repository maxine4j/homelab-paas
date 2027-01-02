import type { UiServiceSummary } from "@homelab-paas/shared-contracts";
import type { ReactNode } from "react";

import { RevisionDetails } from "../components/revision-details.tsx";
import { StatusBadges } from "../components/status-badge.tsx";

export const ServicesPage = ({ services, actions }: { services: UiServiceSummary[]; actions?: ReactNode }) => (
	<>
		<div className='page-heading'>
			<div>
				<p className='eyebrow'>Cluster overview</p>
				<h1>
					Services <span className='count'>{services.length}</span>
				</h1>
				<p>Configured services and their sync and health status.</p>
			</div>
			{actions}
		</div>
		{services.length === 0 ? (
			<section className='empty'>
				<h2>No services configured</h2>
				<p>Add a Git source to deploy your first service.</p>
				<a href='#/cluster'>Open cluster configuration</a>
			</section>
		) : (
			<div className='card-grid'>
				{services.map((service) => (
					<article className='card service-card' key={service.serviceId}>
						<div className='service-card-heading'>
							<h2>
								<a
									className='service-card-link'
									href={`#/services/${service.serviceId}`}
									title={service.serviceId}
								>
									{service.serviceId}
								</a>
							</h2>
							<StatusBadges health={service.health} sync={service.sync} />
						</div>
						{service.primaryUrl && (
							<a
								className='primary-web-link'
								href={service.primaryUrl}
								target='_blank'
								rel='noreferrer'
								title={service.primaryUrl}
							>
								<span className='service-hostname'>{new URL(service.primaryUrl).host}</span>
								<span aria-hidden='true'>↗</span>
							</a>
						)}
						<dl className='service-revisions'>
							<div>
								<dt>Revision</dt>
								<RevisionDetails
									revision={service.activeRevision?.slice(0, 12)}
									metadata={service.activeRevisionMetadata}
									fallback='Not deployed'
									compact
								/>
							</div>
						</dl>
					</article>
				))}
			</div>
		)}
	</>
);
