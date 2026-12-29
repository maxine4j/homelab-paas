import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { z } from "zod";

import type {
	PasskeyAssertion,
	PasskeyAuthenticationOptions,
	PasskeyAuthenticationVerification,
	PasskeyRegistrationOptions,
	PasskeyRegistrationOptionsInput,
	PasskeyRegistrationResponse,
	PasskeyRegistrationVerification,
	PasskeyResponse,
	VerifiedPasskeyRegistration,
} from "./types.ts";

const encoded = z.base64url().min(1);
const registrationResponseSchema = z
	.object({
		id: encoded,
		rawId: encoded,
		type: z.literal("public-key"),
		clientExtensionResults: z.object({}),
		response: z.object({
			clientDataJSON: encoded,
			attestationObject: encoded,
			transports: z.array(z.enum(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"])).optional(),
		}),
	})
	.refine(({ id, rawId }) => id === rawId);

const assertionSchema = z
	.object({
		id: encoded,
		rawId: encoded,
		type: z.literal("public-key"),
		response: z.object({
			clientDataJSON: encoded,
			authenticatorData: encoded,
			signature: encoded,
			userHandle: encoded,
		}),
	})
	.refine(({ id, rawId }) => id === rawId);

const clientDataSchema = z.object({ challenge: encoded });

const readChallenge = (clientDataJSON: string): string | undefined => {
	try {
		const data: unknown = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8"));
		return clientDataSchema.safeParse(data).data?.challenge;
	} catch {
		return undefined;
	}
};

export const parsePasskeyRegistration = (body: unknown): PasskeyResponse<PasskeyRegistrationResponse> | undefined => {
	const response = registrationResponseSchema.safeParse(body).data;
	if (!response) return undefined;
	const challenge = readChallenge(response.response.clientDataJSON);
	return challenge ? { challenge, response } : undefined;
};

export interface IPasskeyWebAuthn {
	generateRegistration(input: PasskeyRegistrationOptionsInput): Promise<PasskeyRegistrationOptions>;
	/** Returns only verified credential data. An invalid response may be rejected by the verifier. */
	verifyRegistration(input: PasskeyRegistrationVerification): Promise<VerifiedPasskeyRegistration | undefined>;
}

interface RegistrationSdk {
	generateRegistrationOptions: typeof generateRegistrationOptions;
	verifyRegistrationResponse: typeof verifyRegistrationResponse;
}

export interface IPasskeyAuthenticationWebAuthn {
	generateAuthentication(rpId: string): Promise<PasskeyAuthenticationOptions>;
	parseAssertion(response: unknown): PasskeyResponse<PasskeyAssertion> | undefined;
	/** Returns the verified counter, including zero. Invalid assertions may be rejected by the verifier. */
	verifyAuthentication(input: PasskeyAuthenticationVerification): Promise<number | undefined>;
}

export class PasskeyWebAuthn implements IPasskeyWebAuthn, IPasskeyAuthenticationWebAuthn {
	constructor(private readonly sdk: RegistrationSdk = { generateRegistrationOptions, verifyRegistrationResponse }) {}

	generateRegistration(input: PasskeyRegistrationOptionsInput): Promise<PasskeyRegistrationOptions> {
		return this.sdk.generateRegistrationOptions({
			rpName: "Homelab PaaS",
			rpID: input.rpId,
			userName: input.username,
			userID: input.userHandle,
			excludeCredentials: input.excludedCredentialIds.map((id) => ({ id })),
			attestationType: "none",
			authenticatorSelection: { residentKey: "required", userVerification: "required" },
		});
	}

	async verifyRegistration(input: PasskeyRegistrationVerification): Promise<VerifiedPasskeyRegistration | undefined> {
		const result = await this.sdk.verifyRegistrationResponse({
			response: input.response,
			expectedChallenge: input.challenge,
			expectedOrigin: input.origin,
			expectedRPID: input.rpId,
			requireUserVerification: true,
		});
		if (!result.verified) return undefined;
		return result.registrationInfo.credential;
	}

	generateAuthentication(rpId: string): Promise<PasskeyAuthenticationOptions> {
		return generateAuthenticationOptions({ rpID: rpId, userVerification: "required" });
	}

	parseAssertion(body: unknown): PasskeyResponse<PasskeyAssertion> | undefined {
		const response = assertionSchema.safeParse(body).data;
		if (!response) return undefined;
		const challenge = readChallenge(response.response.clientDataJSON);
		return challenge ? { challenge, response } : undefined;
	}

	async verifyAuthentication(input: PasskeyAuthenticationVerification): Promise<number | undefined> {
		const { id, publicKey, counter } = input.credential;
		const result = await verifyAuthenticationResponse({
			response: { ...input.assertion, clientExtensionResults: {} },
			expectedChallenge: input.challenge,
			expectedOrigin: input.origin,
			expectedRPID: input.rpId,
			credential: { id, publicKey, counter },
			requireUserVerification: true,
		});
		if (result.verified) return result.authenticationInfo.newCounter;
		return undefined;
	}
}
