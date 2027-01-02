export interface UiAuthUser {
	id: string;
	username: string;
	email: string;
	role: "admin";
}

export type UiAuthStatus = { state: "setup" } | { state: "sign-in" } | { state: "authenticated"; user: UiAuthUser };

export interface UiSetupOptionsRequest {
	code: string;
	username: string;
	email: string;
}

export interface UiPasskeyLoginOptionsRequest {
	redirectUri?: string;
}

export interface UiPasskeyLoginResult {
	redirectUri: string;
}

export interface UiAccountPasskey {
	id: string;
	transports: string[];
	/** Unix timestamp in milliseconds. */
	createdAt: number;
}

export interface UiAccount {
	user: UiAuthUser;
	passkeys: UiAccountPasskey[];
}
