import { join } from "node:path/posix";

export const configDirectory = "/etc/paas";
export const configPath = join(configDirectory, "config.yaml");
export const secretDirectory = join(configDirectory, "env");

export const dataDirectory = "/var/lib/paas";
export const platformDirectory = join(dataDirectory, "platform");
export const servicesDirectory = join(dataDirectory, "services");
export const authDatabasePath = join(platformDirectory, "auth/auth.sqlite");
export const dashboardDirectory = join(platformDirectory, "grafana/dashboards");
export const envoyDirectory = join(platformDirectory, "envoy");
export const tlsDirectory = join(platformDirectory, "tls");
export const ingressTlsDirectory = join(tlsDirectory, "ingress");
export const updateDirectory = join(platformDirectory, "update");

export const runtimeDirectory = "/run/paas";
export const envoyAdminDirectory = join(runtimeDirectory, "envoy-admin");
export const staticIngressDirectory = join(runtimeDirectory, "static-ingress");
