/** Domain templates apply only to literal workload environment values, never secrets. */
export const resolveDomainTemplate = (value: string, domains: Readonly<Record<string, string | undefined>>): string => {
	if (!value.includes("${")) return value;
	const expanded = value.replace(/\$\{([^}]*)\}/g, (_match, name: string) => {
		const domain = Object.hasOwn(domains, name) ? domains[name] : undefined;
		if (!domain) throw new Error("Invalid or unavailable environment domain template");
		return domain;
	});
	if (expanded.includes("${")) throw new Error("Invalid environment domain template");
	return expanded;
};
