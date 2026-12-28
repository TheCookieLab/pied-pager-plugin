/** Shared push fixtures: an APNs key, a device's push registration, a fake sender and a question. */
import { generateKeyPairSync } from "node:crypto";
import { parseAsk } from "../omp/form";
import type { PendingRequest } from "../core/protocol";
import type { ApnsMessage, PushResult, PushSender } from "../core/push";
import type { ApnsCredentials, HostState, PushRegistration } from "../core/state";
import { FORM, testState } from "./helpers";

export function apnsKey(): string {
	return generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
}

export const CREDENTIALS: ApnsCredentials = { teamId: "TEAM123456", keyId: "KEY1234567", privateKey: apnsKey() };
export const TOKEN = "a".repeat(64);
export const TARGET: PushRegistration = { token: TOKEN, environment: "development", topic: "com.thecookielab.piedpager", updatedAt: "" };
export const RELAY = `ppr1.${"0".repeat(32)}.${"x".repeat(43)}`;

export function request(overrides: Partial<PendingRequest> = {}, form = FORM): PendingRequest {
	const parsed = parseAsk(form)!;
	return {
		requestId: "0190f2c4-0000-7000-8000-000000000001",
		revision: 1,
		fingerprint: "f",
		toolCallId: "t",
		origin: { hostId: "host", hostName: "Studio Mac", sessionId: "s1", project: "pied-pager", subagent: false },
		form: parsed.schema,
		defaults: parsed.defaults,
		createdAt: new Date().toISOString(),
		expiresAt: null,
		state: "open",
		...overrides,
	};
}

/** Records what would go to APNs, answering with `results` in turn (then success). */
export function fakeSender(results: PushResult[] = []) {
	const sent: { target: PushRegistration; message: ApnsMessage }[] = [];
	const sender: PushSender = {
		send: async (target, message) => {
			sent.push({ target, message });
			return results.shift() ?? { ok: true };
		},
		close: () => {},
	};
	return { sent, factory: () => sender };
}

export async function stateWithDevice(push = true): Promise<HostState> {
	const state = await testState();
	state.addDevice({ deviceId: "phone-0001", name: "David's iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
	if (push) state.setPush("phone-0001", TARGET);
	state.saveApns(CREDENTIALS);
	return state;
}


/** A device's preview key: base64 of 32 bytes. */
export const PREVIEW_KEY_B64 = Buffer.alloc(32, 7).toString("base64");

/**
 * One sealed preview with a fixed key and nonce. The app's tests (PiedPagerTests/BannerPreviewTests.swift) open
 * the same text, so a change here that the app can't read fails there.
 */
export const PREVIEW_VECTOR = {
	key: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
	nonce: "000102030405060708090a0b",
	alert: {"title": "🙋 pied-pager has a question", "subtitle": "On Studio Mac", "body": "Which database should the new service use? “Postgres” or SQLite…"},
	context: { hostId: "host-1", kind: "question", id: "0190f2c4-0000-7000-8000-000000000001" } as const,
	sealed:
		"AAECAwQFBgcICQoLPCCgOf_U7jn5KOPn1MtCT3NJHr_QCzYZXEqV5HoMcpJpcd3czuFj7RHXC4Tn6QoUzCoV7y6_17ZatRA7V43VvYRJohO88WsAf3aGTI3gapEasOs1HgowAN2Z_7gZktj-rtgqjss0pH6-aFbXaBtECJoUB9mVrEb_bYokqL3GjI4nAm-1wLC5NnsDyDwdtT7iZaWvXEF0ccoqfZVX2vLJzrO3vjXJ3-xeh0P92v-gppu97uoCq4tTnEX_4OdR5ZfTM2yq2i399ukXdvPGmmH5pMFe2FYdIJrRUbG652For9pjA_SPxgAjBXJnmCiVMVxxiLOZVb0QqYU3S0dTq7xioTTx0rC9-mgeV_9SJ5cNGir6lOrtoKuhj1EPTXEq1JprISP-aJrl7jeyHBp6KrWA87jqe35ptO83uBE9NrcdZcnptV8Kq0BYyYPAWwB98z1Cszr3pLw0pShpg1hGrZFo33kP2fmldFLrAI-EA7eVQgik3T9ZztEg4b_FFPz8d3kShaPg-acn8_yBUN5fHmAyp8IrTJu_AHL0HTD-Zm3Gm3Y5WndL4_FxUoCY_HLf2JCFfUtkMjyjAMXHmcPNpos_WFpajv2Od59dyzrAd9G09XFJqkty47o-HGPlmpAx36aUOc8JIbez_-5xiiStyIzNoLCM8bodjsEAlyKxfefIczyBTMrYnxH8d2GbwV0aMkGYp5IbGk5b8pSvRWAXl3Q-kEwvFqfMZ5ArEPR3hupPe81mj7cfjeVURSrHCuCqAKpxU83qLhQgF2zwgJajpLhtpye2vpQ1qdHPli-ahQP4C_2XYLcK-leUthW7_KMwRvZ1WbNkDRScmf87Miky_faHCgXxrWCW4zjxN-5NBtIfLbROXamROgmwzGD6n8Twxbjto7VnDThrXnyXBeibOWESpE9h5Z1X5-rX5cAXC-NQMDF4h_5zJkDtGUYjZ5jq1gWnWWsedYhq-MLq37CumaDw5o5yHevM5w3uN-6nJtHwPYxjMVB4wSGP15bAmaHnR7qvy8shfe4g8de8pGLGS366wqz7cQOdoNWmV9PEc6CdtriQ83snV-A9_z-BnbqHFgOt1ipmiFe6ofAWV-SPFm2BgBfSeVicnuOr4NvfovYom4A381V1ZCXSXgoA0cmFcNiCJ1POe8jkvW6vh5R_4152jPjwnXzCUvuwob7GVuT-d5Yh5IDv55cOG18aoO5vHacHSvd-41eD5pQ4wuoN4-N4947WDBhGn7ONc09FBOFlCgbG1TitaA-RkPlH2V8tdUCKEji4OoYl0ekM8ZY96yl3onAJEebbKmdgcpH2DIyRjm3M0oJ-Y5lUBfGOZ9Vp1DtspMPVhyoRCxioz32yu3Zuj-jUapZhL5fpEP7IrQnwTAM",
};
