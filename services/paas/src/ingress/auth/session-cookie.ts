import type { AuthAudience } from "./types.ts";

const sessionCookieNames: Record<AuthAudience, string> = {
	management: "__Host-paas_management",
	internal: "__Secure-paas_internal",
	public: "__Secure-paas_public",
};

export const passkeyAttemptCookie = "__Host-paas_passkey";
export const setupAttemptCookie = "__Host-paas_setup";

const platformCookies = new Set([...Object.values(sessionCookieNames), passkeyAttemptCookie, setupAttemptCookie]);
const cookieAttributes = "Path=/; HttpOnly; Secure; SameSite=Lax";
const cookieParts = (header: string | undefined): string[] => header?.split(";").map((part) => part.trim()) ?? [];
const cookieName = (part: string): string => part.split("=", 1).at(0)?.trim() ?? "";

/** Reject duplicate names, including cookies with whitespace around their names. */
export const readOpaqueCookie = (header: string | undefined, name: string): string | undefined => {
	const values = cookieParts(header).filter((part) => cookieName(part) === name);
	if (values.length !== 1) return undefined;
	const value = values.at(0)?.slice(name.length + 1);
	return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
};

export const readSessionCookie = (header: string | undefined, audience: AuthAudience): string | undefined =>
	readOpaqueCookie(header, sessionCookieNames[audience]);

export const sessionCookie = (audience: AuthAudience, baseDomain: string, token = "", maxAgeSeconds = 0): string => {
	const domain = audience === "management" ? "" : ` Domain=${audience}.${baseDomain};`;
	return `${sessionCookieNames[audience]}=${token};${domain} ${cookieAttributes}; Max-Age=${maxAgeSeconds}`;
};

export const attemptCookie = (name: string, nonce: string): string =>
	`${name}=${nonce}; ${cookieAttributes}; Max-Age=300`;

export const stripPlatformCookies = (header: string | undefined): string =>
	cookieParts(header)
		.filter((part) => part && !platformCookies.has(cookieName(part)))
		.join("; ");
