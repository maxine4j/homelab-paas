import type { UiService } from "@homelab-paas/shared-contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { ConfigView } from "../components/config-view.tsx";
import { ServiceEvents } from "../components/service-events.tsx";
import { parseRoute } from "../hooks/use-route.ts";
import { ClusterPage } from "./cluster-page.tsx";
import { ResourceEventsPage } from "./resource-events-page.tsx";
import { ResourcePage } from "./resource-page.tsx";
import { ServiceEventsPage } from "./service-events-page.tsx";
import { ServicePage } from "./service-page.tsx";
import { ServicesPage } from "./services-page.tsx";

test("resource heading shows its full ingress URL in a new tab without container counts", () => {
	const html = renderToStaticMarkup(
		<ResourcePage
			serviceId='demo'
			tab='config'
			resource={{
				resourceId: "app",
				type: "web",
				health: "Healthy",
				sync: "Synced",
				containers: [],
				url: "https://app.example.test/path",
			}}
		/>,
	);
	expect(html).toContain(
		'class="primary-web-link" href="https://app.example.test/path" target="_blank" rel="noreferrer"',
	);
	expect(html).toContain("https://app.example.test/path");
	expect(html).not.toContain("observed containers");
	expect(html).not.toContain("Open resource");
});

test("resource descriptor has its own route and tab between Overview and Logs", () => {
	expect(parseRoute("#/services/demo/resources/app/descriptor")).toEqual({
		page: "resource",
		serviceId: "demo",
		resourceId: "app",
		tab: "descriptor",
	});
	const resource = {
		resourceId: "app",
		type: "web",
		health: "Healthy",
		sync: "Synced",
		containers: [],
		config: { image: "app:1" },
		configYaml: "image: app:1\n",
	} as const;
	const html = renderToStaticMarkup(
		<ResourcePage serviceId='demo' tab='descriptor' resource={{ ...resource, containers: [] }} />,
	);
	expect(html).toContain('href="#/services/demo/resources/app/descriptor" aria-current="page"');
	expect(html.indexOf(">Overview</a>")).toBeLessThan(html.indexOf(">Descriptor</a>"));
	expect(html.indexOf(">Descriptor</a>")).toBeLessThan(html.indexOf(">Logs</a>"));
	expect(html).toContain('aria-label="Resource descriptor YAML"');
	expect(html).toContain('class="language-yaml"');
	expect(html.replace(/<[^>]*>/g, "")).toContain("image: app:1\n");
	expect(html).not.toContain("Recent events");
	const overview = renderToStaticMarkup(
		<ResourcePage serviceId='demo' tab='config' resource={{ ...resource, containers: [] }} />,
	);
	expect(overview).not.toContain('aria-label="Resource descriptor YAML"');
	const unavailable = renderToStaticMarkup(
		<ResourcePage
			serviceId='demo'
			tab='descriptor'
			resource={{ ...resource, containers: [], configYaml: undefined }}
		/>,
	);
	expect(unavailable).toContain("Descriptor YAML unavailable.");
});

test("service overview shows aggregate health history", () => {
	const html = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: {},
				descriptorStatus: "available",
				resources: [],
				healthTimeline: { observedAt: Date.now(), periods: [] },
			}}
		/>,
	);
	expect(html).toContain('aria-label="Service health history"');
});

test("cluster has Config and control-plane Logs tabs with direct navigation", () => {
	expect(parseRoute("#/cluster/logs")).toEqual({ page: "cluster", tab: "logs" });
	expect(parseRoute("#/cluster/unknown")).toEqual({ page: "missing" });
	const html = renderToStaticMarkup(
		<ClusterPage tab='logs' logs={{ containerId: "control", content: "control-plane ready", tail: 200 }} />,
	);
	expect(html).toContain('href="#/cluster"');
	expect(html).toContain('href="#/cluster/logs" aria-current="page"');
	expect(html).toContain(">PaaS logs</a>");
	expect(html.replace(/<[^>]*>/g, "")).toContain("control-plane ready");
	expect(html).toContain("Copy recent logs");
	expect(html).not.toContain("Save configuration");
	expect(renderToStaticMarkup(<ClusterPage tab='logs' logError='Logs unavailable' />)).toContain("Logs unavailable");
});

test("cluster ingress logs have their own route and work without configuration", () => {
	expect(parseRoute("#/cluster/ingress-logs")).toEqual({ page: "cluster", tab: "ingress-logs" });
	const html = renderToStaticMarkup(
		<ClusterPage tab='ingress-logs' logs={{ containerId: "envoy", content: "ingress ready", tail: 200 }} />,
	);
	expect(html).toMatch(/href="#\/cluster\/ingress-logs" aria-current="page"><svg\b[^]*?<\/svg>Ingress logs<\/a>/);
	expect(html).toContain('aria-label="Ingress logs"');
	expect(html).toContain("ingress ready");
	expect(html).not.toContain("Save configuration");
	expect(renderToStaticMarkup(<ClusterPage tab='ingress-logs' logError='Ingress unavailable' />)).toContain(
		"Ingress unavailable",
	);
});

test("Descriptor tab routes to selectable redacted YAML with an unavailable fallback", () => {
	expect(parseRoute("#/services/demo/descriptor")).toEqual({ page: "service", serviceId: "demo", tab: "descriptor" });
	const service = {
		serviceId: "demo",
		sync: "Synced",
		health: "Healthy",
		source: {},
		descriptorStatus: "available",
		resources: [],
		descriptorYaml: "serviceId: demo\n",
	} satisfies UiService;
	const html = renderToStaticMarkup(<ServicePage service={service} tab='descriptor' />);
	expect(html).toContain('href="#/services/demo/descriptor" aria-current="page"');
	expect(html).toContain('aria-label="Service descriptor YAML"');
	expect(html).toContain('class="language-yaml"');
	expect(html.replace(/<[^>]*>/g, "")).toContain("serviceId: demo");
	expect(
		renderToStaticMarkup(<ServicePage service={{ ...service, descriptorYaml: undefined }} tab='descriptor' />),
	).toContain("Descriptor YAML unavailable");
});

test("Secrets is an independent service route and remains linked from service event pages", () => {
	expect(parseRoute("#/services/demo/secrets")).toEqual({ page: "secrets", serviceId: "demo" });
	expect(renderToStaticMarkup(<ServiceEventsPage serviceId='demo' events={[]} />)).toContain(
		'href="#/services/demo/secrets"',
	);
});

test("secret failure events link directly to the service Secrets editor", () => {
	const html = renderToStaticMarkup(
		<ServiceEvents
			serviceId='demo'
			events={[
				{
					timestamp: 0,
					event: "reconciliation.failed",
					level: "error",
					message: "Missing secrets",
					secretFailure: {
						reason: "missing-variables",
						filePath: "/env/demo.env",
						missingVariables: ["FIRST", "SECOND"],
					},
				},
			]}
		/>,
	);
	expect(html).toContain('href="#/services/demo/secrets"');
	expect(html).toContain("FIRST, SECOND");
});

test.each(["Progressing", "Missing", "Healthy", "Degraded", "Unknown"] as const)(
	"resource %s health sits beside its heading and replaces card container status",
	(health) => {
		const resource = {
			resourceId: "app",
			type: "web",
			sync: "Synced" as const,
			health,
			containers: [
				{ id: "c", resourceId: "app", imageId: "image", revision: "rev", state: "running", running: true },
			],
		};
		const html = renderToStaticMarkup(<ResourcePage serviceId='demo' resource={resource} tab='config' />);
		expect(html).toMatch(new RegExp(`class="service-identity"><h1>app</h1>[^]*?badge-${health.toLowerCase()}`));
		expect(html).toContain("badge-running");
		expect(html).toContain("running");
		const cards = renderToStaticMarkup(
			<ServicePage
				service={{
					serviceId: "demo",
					sync: "Synced",
					health: "Healthy",
					source: {},
					descriptorStatus: "available",
					resources: [resource],
				}}
			/>,
		);
		expect(cards).toMatch(new RegExp(`card resource-link[^]*?badge-${health.toLowerCase()}`));
		expect(cards).not.toContain("badge-running");
	},
);

test("web inspection links to the resource host and primary service alias", () => {
	const html = renderToStaticMarkup(
		<ResourcePage
			serviceId='demo'
			tab='config'
			resource={{
				resourceId: "app",
				sync: "OutOfSync",
				health: "Missing",
				type: "web",
				containers: [],
				url: "https://app.demo.example.test",
				primaryUrl: "https://demo.example.test",
			}}
		/>,
	);
	expect(html).toContain('href="https://app.demo.example.test"');
	expect(html).toContain('href="https://demo.example.test"');
});

test("cluster and service pages expose configuration, deployment status and resource navigation", () => {
	expect(
		renderToStaticMarkup(
			<ClusterPage cluster={{ clusterId: "local", config: { version: 1 }, revision: "r1", fields: [] }} />,
		),
	).toContain("<h1>Cluster</h1>");
	const services = renderToStaticMarkup(
		<ServicesPage services={[{ serviceId: "demo", sync: "OutOfSync", health: "Degraded" }]} />,
	);
	expect(services).toContain("#/services/demo");
	expect(services).toContain("Degraded");
	expect(renderToStaticMarkup(<ServicesPage services={[]} />)).toContain("No services configured");
	const detail = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: {},
				descriptorStatus: "unavailable",
				resources: [{ resourceId: "app", type: "web", sync: "OutOfSync", health: "Missing", containers: [] }],
			}}
		/>,
	);
	expect(detail).toContain("#/services/demo/resources/app");
	expect(detail).toContain("Descriptor unavailable");
	expect(detail).toContain("badge-missing");
	expect(detail).not.toContain("No containers");
});

test("service details omit the Service label and separate services back link", () => {
	const html = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: {},
				descriptorStatus: "available",
				resources: [],
			}}
		/>,
	);
	expect(html).not.toContain('<p class="eyebrow">Service</p>');
	expect(html).not.toContain('href="#/services"');
	expect(html).toContain("<h1>demo</h1>");
	expect(html).toContain("badge-healthy");
});

test("service cards show identity and statuses above ingress and compact revisions without descriptions", () => {
	const html = renderToStaticMarkup(
		<ServicesPage
			services={[
				{
					serviceId: "demo",
					sync: "Synced",
					health: "Healthy",
					activeRevision: "active123",
					desiredRevision: "desired456",
					description: "Document <archive>",
					primaryUrl: "https://demo.example.com",
					activeRevisionMetadata: {
						message: "Deploy <web>\n\nFull details",
						authorName: "Alex",
						authoredAt: "2026-10-26T00:00:00Z",
					},
				},
			]}
		/>,
	);
	expect(html).toMatch(
		/service-card-heading[^]*<h2>[^]*demo[^]*<\/h2>[^]*badge-healthy[^]*badge-synced[^]*<\/span><\/div><a class="primary-web-link"/,
	);
	expect(html).toContain('class="service-card-link" href="#/services/demo"');
	expect(html).toMatch(/href="https:\/\/demo.example.com" target="_blank" rel="noreferrer"/);
	expect(html).not.toContain("Document &lt;archive&gt;");
	expect(html).toMatch(/service-hostname[^]*demo.example.com[^]*↗[^]*<dt>Revision<\/dt>[^]*active123/);
	expect(html).toContain('class="revision-summary"');
	expect(html).toContain('title="Deploy &lt;web&gt;\n\nFull details"');
	expect(html).toContain("Alex");
	expect(html).toContain('dateTime="2026-10-26T00:00:00Z"');
	expect(html).not.toContain("desired456");
	expect(html).not.toContain("Desired revision");
	expect(html).not.toMatch(/<a\s[^>]*>(?:(?!<\/a>)[^])*<a\s/);
	expect(html).not.toContain("View resources");
	expect(html).not.toContain('eyebrow">Service</span>');
});

test("service revisions link their own remote commits in Overview and retain commit metadata", () => {
	const service = {
		serviceId: "demo",
		sync: "Synced" as const,
		health: "Healthy" as const,
		source: { remote: "https://github.com/owner/repo.git" },
		descriptorStatus: "available" as const,
		resources: [],
		activeRevision: "active123",
		descriptorRevision: "descriptor456",
		activeRevisionMetadata: {
			authorName: "Alex <admin>",
			authoredAt: "2026-10-26T00:00:00Z",
			message: "Deploy <script>\n\nDetails",
		},
		descriptorRevisionMetadata: {
			authorName: "Sam",
			authoredAt: "2026-10-25T00:00:00Z",
			message: "Update descriptor",
		},
	};
	const html = renderToStaticMarkup(<ServicePage service={service} />);
	expect(html).toMatch(
		/<nav class="tabs"[^]*<section class="service-commit-panels" aria-label="Service revisions">[^]*Active revision[^]*>active1<\/a>[^]*Desired revision[^]*>descrip<\/a>/,
	);
	expect(html).toContain('title="active123"');
	expect(html).toContain('title="descriptor456"');
	expect(html).toContain('href="https://github.com/owner/repo/commit/active123"');
	expect(html).toContain('href="https://github.com/owner/repo/commit/descriptor456"');
	expect(html).toContain("Update descriptor");
	expect(html).toContain("Deploy &lt;script&gt;");
	expect(html).toContain("Alex &lt;admin&gt;");
	expect(html).toContain("Sam");
	expect(html).toContain('dateTime="2026-10-26T00:00:00Z"');
	expect(html).not.toContain('<dl class="summary">');
	expect(html).not.toContain("Desired resources alongside observed containers.");
	expect(renderToStaticMarkup(<ServicesPage services={[service]} />)).not.toContain("Update descriptor");
});

test("service heading exposes a Source repository link with and without primary ingress", () => {
	const sourceLink = 'class="primary-web-link" href="https://github.com/owner/repo" target="_blank" rel="noreferrer"';
	const service = {
		serviceId: "demo",
		sync: "Synced" as const,
		health: "Healthy" as const,
		source: { remote: "https://github.com/owner/repo.git" },
		descriptorStatus: "available" as const,
		resources: [],
	};
	for (const tab of ["overview", "resources", "descriptor"] as const) {
		const html = renderToStaticMarkup(<ServicePage service={service} tab={tab} />);
		expect(html).toContain(sourceLink);
		expect(html).toContain("Source repository");
		expect(html.indexOf(sourceLink)).toBeGreaterThan(html.indexOf("<h1>"));
	}
	const ingress = {
		...service,
		resources: [
			{
				resourceId: "web",
				type: "web",
				sync: "Synced" as const,
				health: "Healthy" as const,
				primaryUrl: "https://demo.example.test",
				containers: [],
			},
		],
	};
	const html = renderToStaticMarkup(<ServicePage service={ingress} />);
	expect(html).toContain(sourceLink);
	expect(html).toContain('href="https://demo.example.test"');
	expect(html.indexOf(sourceLink)).toBeLessThan(html.indexOf('href="https://demo.example.test"'));
});

test("unknown hosts expose the exact configured URL and plain revision hashes", () => {
	const html = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: { remote: "https://git.example.test/group/repo" },
				descriptorStatus: "available",
				resources: [],
				activeRevision: "active123",
				descriptorRevision: "descriptor456",
			}}
		/>,
	);
	expect(html).toContain(
		'class="primary-web-link" href="https://git.example.test/group/repo" target="_blank" rel="noreferrer"',
	);
	expect(html).toContain(">active1</span>");
	expect(html).toContain(">descrip</span>");
	expect(html).not.toContain("revision-link");
});

test("active and desired revisions link different full commits without provider wording", () => {
	const active = "a".repeat(40);
	const descriptor = "b".repeat(40);
	const html = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: { remote: "git@github.com:owner/repo.git" },
				descriptorStatus: "available",
				resources: [],
				activeRevision: active,
				descriptorRevision: descriptor,
			}}
		/>,
	);
	expect(html).toContain(`href="https://github.com/owner/repo/commit/${active}"`);
	expect(html).toContain(`href="https://github.com/owner/repo/commit/${descriptor}"`);
	expect(html).toContain(`aria-label="View active revision ${active}"`);
	expect(html).toContain(`aria-label="View desired revision ${descriptor}"`);
	expect(html).not.toContain("GitHub");
});

test("service revision hashes stay visible when metadata is unavailable", () => {
	const html = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: {},
				descriptorStatus: "available",
				resources: [],
				activeRevision: "active123",
				descriptorRevision: "descriptor456",
			}}
		/>,
	);
	expect(html).toContain("active123");
	expect(html).toContain("descriptor456");
	expect(html).toContain(">active1</span>");
	expect(html).toContain(">descrip</span>");
	expect(html.match(/Commit details unavailable/g)).toHaveLength(2);
	expect(html).not.toContain("Source repository");
});

test("service cards show commit details only for the active revision", () => {
	const metadata = {
		message: "Deploy <web>\n\nFull details",
		authorName: "Alex",
		authoredAt: "2026-10-26T00:00:00Z",
	};
	const html = renderToStaticMarkup(
		<ServicesPage
			services={[
				{
					serviceId: "demo",
					sync: "Synced",
					health: "Healthy",
					activeRevision: "active",
					desiredRevision: "desired",
					activeRevisionMetadata: metadata,
					desiredRevisionMetadata: { ...metadata, message: "Next deployment", authorName: "Sam" },
				},
			]}
		/>,
	);
	expect(html).toContain("Deploy &lt;web&gt;\n\nFull details");
	expect(html).toContain("Alex");
	expect(html).not.toContain("Next deployment");
	expect(html).not.toContain("Sam");
	expect(html.match(/dateTime="2026-10-26T00:00:00Z"/g)).toHaveLength(1);
	const unavailable = renderToStaticMarkup(
		<ServicesPage
			services={[
				{
					serviceId: "demo",
					sync: "Synced",
					health: "Healthy",
					activeRevision: "active",
					desiredRevision: "desired",
				},
			]}
		/>,
	);
	expect(unavailable.match(/Commit details unavailable/g)).toHaveLength(1);
	const missing = renderToStaticMarkup(
		<ServicesPage services={[{ serviceId: "demo", sync: "Unknown", health: "Unknown" }]} />,
	);
	expect(missing).toContain("Not deployed");
	expect(missing).not.toContain('target="_blank"');
});

const events = [
	{
		timestamp: 1000,
		level: "error" as const,
		event: "reconciliation.failed" as const,
		message: "Cannot resolve application secrets <unsafe>",
		resourceId: "app",
		failures: 9,
		retryAt: 2000,
		revision: "abcdef",
	},
];

test.each(["error", "info"] as const)(
	"%s event cards keep severity and timestamp in their shared first row",
	(level) => {
		const html = renderToStaticMarkup(<ServiceEvents events={[{ ...events[0]!, level }]} />);
		expect(html).toMatch(
			new RegExp(
				`service-event-${level}"[^>]*><div class="event-heading"><span class="badge badge-${level}">${level}</span><code>reconciliation.failed</code><time[^]*?</time></div><p class="event-message">`,
			),
		);
	},
);

test("diagnostics show the actual error below the status row, decoded stacks, causes/provider details and YAML context", () => {
	const diagnostics = JSON.stringify({
		error: {
			message: "Port <bind> failed",
			stack: "Error: Port <bind> failed\n    at start (file:///app/services/paas/src/start.ts:1:2)",
			cause: {
				message: "Docker create failed",
				stack: "Error: Docker create failed\n    at create (file:///app/services/paas/src/docker.ts:3:4)",
				status: 500,
				body: { message: "bind source missing" },
			},
		},
		context: { resource: { image: "app:1" } },
		contextYaml: "resource:\n  image: app:1\n",
	});
	const html = renderToStaticMarkup(
		<ServiceEvents
			events={[
				{
					...events[0]!,
					message: "Cannot reconcile worker resource; check Docker, image and private health check",
					diagnostics,
				},
			]}
		/>,
	);
	expect(html).toMatch(/<\/time><\/div><p class="event-message">Port &lt;bind&gt; failed<\/p>/);
	expect(html).not.toContain("Cannot reconcile worker");
	expect(html).toContain("Stack trace</h3><pre");
	expect(html).toContain('class="language-stacktrace"');
	expect(html.replace(/<[^>]*>/g, "")).toContain("\n    at start (src/start.ts:1:2)");
	expect(html.replace(/<[^>]*>/g, "")).toContain("\n    at create (src/docker.ts:3:4)");
	expect(html).not.toContain("file:///app/services/paas/");
	expect(html).toContain("Context</h3><pre");
	expect(html).toContain('class="language-yaml"');
	expect(html.replace(/<[^>]*>/g, "")).toContain("resource:\n  image: app:1\n");
	expect(html).toContain("bind source missing");
	expect(html).toContain("500");
	expect(html).not.toContain("&quot;stack&quot;");
});

test("live configuration and structured diagnostic context use JSON highlighting", () => {
	const config = renderToStaticMarkup(<ConfigView value={{ ready: true }} />);
	expect(config).toContain('class="language-json"');
	expect(config).toContain('class="token property"');
	const html = renderToStaticMarkup(
		<ServiceEvents
			events={[
				{
					...events[0]!,
					diagnostics: JSON.stringify({ error: { message: "failed" }, context: { ready: true } }),
				},
			]}
		/>,
	);
	expect(html).toContain('class="language-json"');
	expect(html).toContain('class="token boolean"');
});

test.each(["Error: plain\n    at start", '{"error":{"message":"partial"\n[truncated]'])(
	"legacy and truncated diagnostics remain readable: %s",
	(diagnostics) => {
		const html = renderToStaticMarkup(<ServiceEvents events={[{ ...events[0]!, diagnostics }]} />);
		expect(html).toContain("Stack trace</h3>");
		expect(html).toContain("Context</h3>");
		expect(html.replace(/<[^>]*>/g, "")).toContain(
			diagnostics.startsWith("Error") ? "    at start" : "[truncated]",
		);
	},
);

test("resource overview shows two exact resource matches and event navigation", () => {
	const history = [
		{ ...events[0]!, message: "Other", resourceId: "app-other" },
		{ ...events[0]!, message: "Service-wide", resourceId: undefined },
		...["Latest", "Earlier", "Oldest"].map((message, index) => ({
			...events[0]!,
			message,
			timestamp: 1000 - index,
		})),
	];
	const html = renderToStaticMarkup(
		<ResourcePage
			serviceId='demo'
			resource={{ resourceId: "app", type: "web", sync: "OutOfSync", health: "Missing", containers: [] }}
			tab='config'
			events={history}
		/>,
	);
	expect(html).toContain('aria-label="Recent resource events"');
	expect(html).toContain("Latest");
	expect(html).toContain("Earlier");
	expect(html).not.toContain("Oldest");
	expect(html).not.toContain("Service-wide");
	expect(html).not.toContain("Other");
	expect(html).toContain('href="#/services/demo/resources/app/events"');
	expect(html).toContain("1 more events...");
});

test("resource history direct links show all exact matches without resource inspection data", () => {
	expect(parseRoute("#/services/demo/resources/app/events")).toEqual({
		page: "resource-events",
		serviceId: "demo",
		resourceId: "app",
	});
	expect(parseRoute("#/services/demo/resources/app/events/extra")).toEqual({ page: "missing" });
	const html = renderToStaticMarkup(
		<ResourceEventsPage
			serviceId='demo'
			resourceId='app'
			events={[...events, { ...events[0]!, resourceId: "other", message: "Other" }]}
		/>,
	);
	expect(html).toContain("Resource events");
	expect(html).toContain('href="#/services/demo/resources/app/config"');
	expect(html).toContain("latest 200 service events");
	expect(html).toContain("&lt;unsafe&gt;");
	expect(html).not.toContain("Other");
});

test("service details show recent failure events and link to service event history", () => {
	const html = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "OutOfSync",
				health: "Degraded",
				source: {},
				descriptorStatus: "unavailable",
				resources: [],
			}}
			events={events}
		/>,
	);
	expect(html).toContain("Cannot resolve application secrets &lt;unsafe&gt;");
	expect(html).toContain("Recent events");
});

test("service overview shows tabs and two recent events above compact resources without the descriptor", () => {
	const html = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: { remote: "https://github.com/example/demo.git", descriptorPath: "service.sd.yaml" },
				descriptorStatus: "available",
				descriptorRevision: "abc1234",
				descriptorYaml:
					"version: 1\nmetadata:\n  serviceId: demo\nresources:\n  app:\n    type: web\n    image: app:1\n",
				descriptor: {
					version: 1,
					metadata: { serviceId: "demo" },
					resources: { app: { type: "web", image: "app:1" } },
				},
				resources: [
					{
						resourceId: "app",
						type: "web",
						sync: "OutOfSync",
						health: "Missing",
						primaryUrl: "https://demo.example.test",
						containers: [],
					},
				],
			}}
			events={[
				...events,
				{ ...events[0]!, timestamp: 500, message: "Earlier event" },
				{ ...events[0]!, timestamp: 100, message: "Oldest event" },
			]}
		/>,
	);
	expect(html).toMatch(/href="#\/services\/demo" aria-current="page"><svg\b[^]*?<\/svg>Overview<\/a>/);
	expect(html).toMatch(/href="#\/services\/demo\/resources"><svg\b[^]*?<\/svg>Resources<\/a>/);
	expect(html).toMatch(/href="#\/services\/demo\/events"><svg\b[^]*?<\/svg>Events<\/a>/);
	expect(html.indexOf("Recent events")).toBeLessThan(html.indexOf("<h2>Resources"));
	expect(html).not.toContain("Service descriptor");
	expect(html).toContain("1 more events...");
	expect(html).toContain("Earlier event");
	expect(html).not.toContain("Oldest event");
	expect(html).not.toContain("Inspect resource");
	expect(html).toMatch(
		/resource-link[^]*href="#\/services\/demo\/resources\/app"><div class="card-top"><h3 title="app">app<\/h3>[^]*badge-missing[^]*badge-outofsync[^]*<\/div><span class="eyebrow">web<\/span>/,
	);
	expect(html).toMatch(
		/service-identity-block"><div class="service-identity"><h1>demo<\/h1>[^]*badge-healthy[^]*<\/div><a class="primary-web-link" href="https:\/\/github\.com\/example\/demo" target="_blank" rel="noreferrer">Source repository[^]*<\/a><\/div><a class="primary-web-link" href="https:\/\/demo\.example\.test"/,
	);
	expect(html).toContain('href="https://demo.example.test" target="_blank" rel="noreferrer"');
	expect(html).toMatch(/primary-web-link[^>]*>demo.example.test[^<]*<svg\b[^>]*aria-hidden="true"[^]*?<\/svg><\/a>/);
	expect(html).not.toContain("&quot;metadata&quot;");
	expect(html).not.toContain("Service source configuration");
});

test("service resources tab supports direct links without changing resource inspection routes", () => {
	expect(parseRoute("#/services/demo/resources")).toEqual({ page: "service", serviceId: "demo", tab: "resources" });
	expect(parseRoute("#/services/demo/resources/app")).toEqual({
		page: "resource",
		serviceId: "demo",
		resourceId: "app",
		tab: "config",
	});
	const html = renderToStaticMarkup(
		<ServicePage
			tab='resources'
			service={{
				serviceId: "demo",
				sync: "Synced",
				health: "Healthy",
				source: {},
				descriptorStatus: "available",
				resources: [],
			}}
		/>,
	);
	expect(html).toMatch(/href="#\/services\/demo\/resources" aria-current="page"><svg\b[^]*?<\/svg>Resources<\/a>/);
	expect(html).toContain("No resources available");
	expect(html).not.toContain("Recent events");
	expect(html).not.toContain("Service descriptor");
});

test("event history direct links resolve and render timestamp, resource, severity and retry details", () => {
	expect(parseRoute("#/services/demo/events")).toEqual({ page: "events", serviceId: "demo" });
	expect(parseRoute("#/services/demo/events/extra")).toEqual({ page: "missing" });
	const html = renderToStaticMarkup(<ServiceEventsPage serviceId='demo' events={events} />);
	expect(html).toContain('href="#/services/demo"');
	expect(html).toContain("reconciliation.failed");
	expect(html).toContain("error");
	expect(html).toContain("app");
	expect(html).toContain("abcdef");
	expect(html).toContain("Attempt 9");
	expect(html).toContain("Next retry");
	expect(html).toContain('dateTime="1970-01-01T00:00:01.000Z"');
	expect(html).toContain("&lt;unsafe&gt;");
});

test("event views distinguish loading, unavailable and empty histories", () => {
	expect(renderToStaticMarkup(<ServiceEvents />)).toContain("Loading events");
	expect(renderToStaticMarkup(<ServiceEvents events={[]} />)).toContain("No events recorded");
	expect(renderToStaticMarkup(<ServiceEvents error='History unavailable' />)).toContain('role="alert"');
	expect(renderToStaticMarkup(<ServiceEvents error='History unavailable' />)).toContain("History unavailable");
});

test("events expose selectable error diagnostics in an escaped disclosure", () => {
	const html = renderToStaticMarkup(
		<ServiceEvents events={[{ ...events[0]!, diagnostics: "Error: <bind failed>\n at start" }]} />,
	);
	expect(html).toContain("<details");
	expect(html).toContain("Error diagnostics");
	expect(html.replace(/<[^>]*>/g, "")).toContain("&lt;bind failed&gt;");
	expect(html.replace(/<[^>]*>/g, "")).toContain(" at start");
});

test("both service event views show missing names, host edit path and safe syntax location", () => {
	const detailed = [
		{
			...events[0]!,
			secretFailure: {
				reason: "missing-variables" as const,
				filePath: "/etc/homelab-paas/env/demo.env",
				hostFilePath: "/srv/config/env/demo.env",
				missingVariables: ["TOKEN", "PASSWORD"],
			},
		},
	];
	const full = renderToStaticMarkup(<ServiceEventsPage serviceId='demo' events={detailed} />);
	const recent = renderToStaticMarkup(
		<ServicePage
			service={{
				serviceId: "demo",
				sync: "OutOfSync",
				health: "Degraded",
				source: {},
				descriptorStatus: "available",
				resources: [],
			}}
			events={detailed}
		/>,
	);
	for (const html of [full, recent]) {
		expect(html).toContain("Missing variables");
		expect(html).toContain("TOKEN, PASSWORD");
		expect(html).toContain("Edit on Docker host");
		expect(html).toContain("/srv/config/env/demo.env");
		expect(html).toContain("/etc/homelab-paas/env/demo.env");
	}
	const syntax = renderToStaticMarkup(
		<ServiceEvents
			events={[{ ...events[0]!, secretFailure: { reason: "invalid-file", filePath: "/env/demo.env", line: 3 } }]}
		/>,
	);
	expect(syntax).toContain("Invalid secret file format");
	expect(syntax).toContain("Line 3");
	expect(syntax).toContain("Host path unavailable");
	expect(syntax).not.toContain("Edit on Docker host");
});

test("cluster presents identity and ingress above an editor limited to Git, reconciliation and services", () => {
	const html = renderToStaticMarkup(
		<ClusterPage
			cluster={{
				clusterId: "local",
				config: {},
				revision: "r1",
				fields: [
					...Object.entries({
						version: 1,
						"metadata.clusterId": "local",
						"ingress.httpPort": 8080,
						"ingress.httpsPort": 8443,
						"session.maxAgeSeconds": 3600,
						"git.pollIntervalSeconds": 5,
						"reconciliation.retryBackoffSeconds": 10,
					}).map(([path, value]) => ({
						path,
						value,
						kind: "text" as const,
						readOnly: false,
						managedByEnvironment: false,
					})),
					{ path: "services", kind: "json", value: {}, readOnly: false, managedByEnvironment: false },
					{
						path: "auth.github.clientSecret",
						kind: "secret",
						configured: true,
						readOnly: false,
						managedByEnvironment: false,
					},
					{
						path: "tls.acme.email",
						kind: "text",
						value: "managed@example.test",
						readOnly: true,
						managedByEnvironment: true,
					},
					{
						path: "ingress.baseDomain",
						kind: "text",
						value: "example.test",
						readOnly: true,
						managedByEnvironment: false,
					},
				],
			}}
		/>,
	);
	const summary = html.slice(html.indexOf('aria-label="Cluster details"'), html.indexOf("<form"));
	for (const value of [
		"Cluster ID",
		"local",
		"Base domain",
		"example.test",
		"HTTP port",
		"8080",
		"HTTPS port",
		"8443",
	])
		expect(summary).toContain(value);
	expect(summary).not.toContain("<input");
	for (const path of [
		"version",
		"metadata.clusterId",
		"ingress.baseDomain",
		"ingress.httpPort",
		"ingress.httpsPort",
		"auth.github.clientSecret",
		"session.maxAgeSeconds",
		"tls.acme.email",
	])
		expect(html).not.toContain(`id="config-${path}"`);
	expect(html).toContain('id="config-git.pollIntervalSeconds"');
	expect(html).toContain('id="config-reconciliation.retryBackoffSeconds"');
	expect(html).toContain("Add service");
	expect(html).toContain("Save configuration");
});

test("resource inspection renders configuration, state and escaped log output", () => {
	const resource = {
		sync: "Synced" as const,
		health: "Healthy" as const,
		resourceId: "app",
		type: "web",
		config: { image: "app:1" },
		configYaml: "image: app:1\n",
		containers: [{ id: "c", resourceId: "app", state: "running", imageId: "sha256:a", revision: "rev" }],
	};
	for (const tab of ["config", "logs"] as const) {
		const html = renderToStaticMarkup(
			<ResourcePage
				serviceId='demo'
				resource={resource}
				tab={tab}
				containerId='c'
				logs={{ containerId: "c", content: "<script>hello</script>", tail: 200 }}
			/>,
		);
		expect(html).toContain('aria-current="page"');
		if (tab === "config") {
			expect(html).not.toContain('aria-label="Resource descriptor YAML"');
			expect(html).not.toContain("Descriptor unavailable.");
			expect(html).toContain("<h2>Configuration</h2>");
			expect(html).toContain("<h2>Live state</h2>");
			expect(html.indexOf("<h2>Configuration</h2>")).toBeLessThan(html.indexOf("<h2>Live state</h2>"));
			expect(html).toContain("running");
			expect(html).not.toContain('href="#/services/demo/resources/app/state"');
		}
		if (tab === "logs") {
			expect(html.replace(/<[^>]*>/g, "")).toContain("&lt;script&gt;");
			expect(html).not.toContain("<script>");
		}
	}
});

test("logs open without a container dropdown for default and explicit container links", () => {
	const resource = {
		sync: "Synced" as const,
		health: "Healthy" as const,
		resourceId: "app",
		type: "web",
		containers: ["first", "second"].map((id) => ({
			id,
			resourceId: "app",
			imageId: "sha256:a",
			state: "running",
			revision: "rev",
		})),
	};
	const initial = renderToStaticMarkup(<ResourcePage serviceId='demo' resource={resource} tab='logs' />);
	expect(initial).not.toContain("<select");
	expect(initial).toContain("Last 200 stdout / stderr lines");
	expect(initial).toContain("Loading logs");
	const explicit = renderToStaticMarkup(
		<ResourcePage serviceId='demo' resource={resource} tab='logs' containerId='second' />,
	);
	expect(explicit).not.toContain("<select");
	expect(explicit).toContain("Loading logs");
	const empty = renderToStaticMarkup(
		<ResourcePage serviceId='demo' resource={{ ...resource, containers: [] }} tab='logs' />,
	);
	expect(empty).toContain("No containers available for logs");
});

test("routes distinguish service/resource inspection and reject unsupported navigation", () => {
	expect(parseRoute("#/services/demo/resources/app/state")).toEqual({
		page: "resource",
		serviceId: "demo",
		resourceId: "app",
		tab: "config",
	});
	expect(parseRoute("#/services/demo/resources/app/logs/c")).toEqual({
		page: "resource",
		serviceId: "demo",
		resourceId: "app",
		tab: "logs",
		containerId: "c",
	});
	expect(parseRoute("#/services/demo")).toEqual({ page: "service", serviceId: "demo" });
	expect(parseRoute("#/cluster")).toEqual({ page: "cluster" });
	expect(parseRoute("#/unknown")).toEqual({ page: "missing" });
});
