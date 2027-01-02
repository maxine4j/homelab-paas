import { z } from "zod";

import { readFile, readdir } from "../../src/util/file.ts";
import { parseYaml } from "../../src/util/yaml.ts";
import { MockHttpServer } from "../util/http-server.ts";

const discovery = z.object({ version_info: z.string(), resources: z.array(z.object({ name: z.string() })) });

/** Describes active/warming resources from published bytes and supplies drain gauges. */
export class MockEnvoy {
	reject = false;
	readonly server: MockHttpServer;
	constructor(directory: string, journal: string[]) {
		this.server = new MockHttpServer(async ({ method, url }) => {
			if (method !== "GET") return undefined;
			if (url.pathname === "/stats")
				return Response.json({
					stats: [
						{ name: "listener_manager.total_listeners_draining", value: 0 },
						{ name: "listener_manager.total_filter_chains_draining", value: 0 },
					],
				});
			if (url.pathname !== "/config_dump") return undefined;
			const cds = discovery.parse(parseYaml((await readFile(`${directory}/cds.yaml`))!, "mock CDS"));
			const lds = discovery.parse(parseYaml((await readFile(`${directory}/lds.yaml`))!, "mock LDS"));
			const routes = await Promise.all(
				(await readdir(directory))
					.filter((name) => name.startsWith("rds-"))
					.map(async (name) =>
						discovery.parse(parseYaml((await readFile(`${directory}/${name}`))!, "mock RDS")),
					),
			);
			journal.push(`envoy:${cds.resources.map(({ name }) => name).join(",")}`);
			return Response.json({
				configs: [
					{
						"@type": "type.googleapis.com/envoy.admin.v3.ClustersConfigDump",
						version_info: cds.version_info,
						dynamic_active_clusters: cds.resources.map((cluster) => ({ cluster })),
						dynamic_warming_clusters: this.reject ? [{}] : [],
					},
					{
						"@type": "type.googleapis.com/envoy.admin.v3.ListenersConfigDump",
						version_info: lds.version_info,
						dynamic_listeners: lds.resources.map((listener) => ({
							name: listener.name,
							active_state: { listener },
						})),
					},
					{
						"@type": "type.googleapis.com/envoy.admin.v3.RoutesConfigDump",
						dynamic_route_configs: routes.flatMap(({ version_info, resources }) =>
							resources.map((route_config) => ({ version_info, route_config })),
						),
					},
				],
			});
		});
	}
}
