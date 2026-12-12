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

