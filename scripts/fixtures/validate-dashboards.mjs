import assert from "node:assert/strict";

import { dashboardUid } from "./dist/reconciler/resources/dashboard/dashboard-reconciler.js";

const grafanaHeaders = { "X-WEBAUTH-USER": "metrics-smoke" };
const home = await fetch("http://grafana:3000/api/dashboards/home", { headers: grafanaHeaders });
assert.equal(home.status, 200);
const { dashboard: homeDashboard } = await home.json();
assert.deepEqual(
	homeDashboard.panels.map((panel) => panel.type),
	["dashlist"],
);

const identities = [
	["docker-overview", "services/metrics/dashboards/docker-overview.json"],
	["paas-control-plane", "services/metrics/dashboards/paas-control-plane.json"],
];
for (const [resourceId, path] of identities) {
	const uid = dashboardUid("metrics", resourceId, path);
	const response = await fetch(`http://grafana:3000/api/dashboards/uid/${uid}`, {
		headers: grafanaHeaders,
	});
	assert.equal(response.status, 200);
	const { dashboard } = await response.json();
	for (const panel of dashboard.panels) {
		for (const target of panel.targets) {
			const query = target.expr
				.replaceAll("$__rate_interval", "2m")
				.replace(/\$(engine|serviceId|revision|cluster)\b/g, ".*");
			const url = new URL("http://victoriametrics:8428/api/v1/query");
			url.searchParams.set("query", query);
			const result = await fetch(url);
			assert.equal(result.status, 200, `${uid}: ${panel.title}: ${await result.clone().text()}`);
			assert.equal((await result.json()).status, "success", `${uid}: ${panel.title}`);
		}
	}
}
console.log("All provisioned dashboard queries accepted by VictoriaMetrics");
