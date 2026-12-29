import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPair, Signer, uuidv7 } from "../../core/crypto";
import { Bridge } from "../../core/hub";
import { PROMPTS_PER_MINUTE, readAudit } from "../../core/prompts";
import { type ModelSubmission, modelSigningString, promptKeySigningString, type WireModel } from "../../core/protocol";
import { RequestBook } from "../../core/requests";
import { type ModelPort, SessionStore, SessionTracker } from "../../core/sessions";
import { HostState } from "../../core/state";
import type { TranscriptEntry } from "../../core/transcript";
import { FAST_TIMING, TestDevice, testState, waitFor } from "../helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const sonnet: WireModel = { provider: "anthropic", id: "claude-sonnet", name: "Sonnet" };
const opus: WireModel = { provider: "anthropic", id: "claude-opus", name: "Opus" };
const gpt: WireModel = { provider: "openai", id: "gpt", name: "GPT" };

/** One agent window on Sonnet at high, signed in to Anthropic only (or one that can't say, like an older Pied Pager). */
async function agentWindow(state: HostState, sessionId: string, options: { models?: boolean } = {}) {
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const tracker = new SessionTracker({ store: new SessionStore(own.home), auditHome: own.home, summaryDelayMs: 5 });
	const bridge = await Bridge.create(own, book, { timing: FAST_TIMING, sessions: tracker });
	const entries: TranscriptEntry[] = [];
	const desk = { model: sonnet, thinking: "high", notes: [] as string[] };
	const models: ModelPort = {
		current: () => ({ model: desk.model, thinking: desk.thinking }),
		thinkingLevels: () => ["off", "low", "high"],
		available: () => [sonnet, opus],
		setModel: async (provider, id) => {
			const model = [sonnet, opus, gpt].find(candidate => candidate.provider === provider && candidate.id === id);
			if (!model) return "unknown_model";
			if (model === gpt) return "no_auth";
			desk.model = model;
			return "switched";
		},
		setThinking: level => {
			desk.thinking = level;
		},
	};
	cleanup.push(() => {
		tracker.dispose();
		bridge.stop();
	});
	await bridge.start();
	const prompts = { send: async () => {}, isIdle: () => true, abort: () => {}, notify: (text: string) => void desk.notes.push(text) };
	tracker.start({ sessionId, agent: "pi", project: "proj", title: () => "Work", entries: () => entries, prompts, ...(options.models === false ? {} : { models }) });
	entries.push({ type: "message", id: `${sessionId}-u`, timestamp: new Date().toISOString(), message: { role: "user", content: "First" } });
	tracker.runStart();
	entries.push({ type: "message", id: `${sessionId}-a`, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
	tracker.runEnd();
	return { bridge, tracker, desk };
}

/** A paired device with a prompt key (on an iPhone it lives behind Face ID). */
async function phoneFor(state: HostState, base: string, name = "Test iPhone") {
	const device = await TestDevice.create(name);
	expect((await device.pair(base, state.config.hostId, state.createPairingCode().code)).status).toBe(200);
	const pair = await generateKeyPair();
	const key = await Signer.from(pair);
	const register = async () => device.call(base, "POST", "/v1/prompt-key", JSON.stringify({ publicKey: pair.publicKey, proof: await key.sign(promptKeySigningString(state.config.hostId, device.deviceId, pair.publicKey)) }));
	const submission = async (sessionId: string, change: { provider?: string; modelId?: string; thinking?: string }, overrides: Partial<ModelSubmission> = {}): Promise<ModelSubmission> => {
		const body = { sessionId, provider: "", modelId: "", thinking: "", ...change, idempotencyKey: uuidv7(), deviceId: device.deviceId, issuedAt: Date.now(), ...overrides };
		return { ...body, signature: overrides.signature ?? (await key.sign(modelSigningString(body))) };
	};
	const send = (body: ModelSubmission, sessionId = body.sessionId) => device.call(base, "POST", `/v1/sessions/${encodeURIComponent(sessionId)}/model`, JSON.stringify(body));
	const change = async (sessionId: string, to: { provider?: string; modelId?: string; thinking?: string }, overrides: Partial<ModelSubmission> = {}) => send(await submission(sessionId, to, overrides));
	const list = (sessionId: string) => device.call(base, "GET", `/v1/sessions/${encodeURIComponent(sessionId)}/models`);
	return { device, register, submission, send, change, list };
}

/** A leader and a follower window, and a phone that may prompt. */
async function computer() {
	const state = await testState();
	const leader = await agentWindow(state, "s-lead");
	const base = leader.bridge.urls()[0]!;
	const follower = await agentWindow(state, "s-follow");
	await waitFor(() => leader.bridge.leading?.listSessions().find(session => session.sessionId === "s-follow")?.model);
	const phone = await phoneFor(state, base);
	await phone.register();
	state.updateConfig({ prompts: true });
	state.allowPrompts("Test iPhone", true);
	return { state, leader, follower, base, phone };
}

const toOpus = { provider: "anthropic", modelId: "claude-opus" };

describe("switching a session's model from a device", () => {
	test("sessions say what they run on, and a change at the desk reaches the phone", async () => {
		const { leader, follower, base, phone } = await computer();
		expect((await phone.device.call(base, "GET", "/v1/host")).body.capabilities).toContain("models");
		const stream = await phone.device.stream(base);
		cleanup.push(() => stream.close());
		const snapshot = await stream.next("snapshot");
		expect(snapshot.type === "snapshot" && (snapshot.sessions ?? []).map(session => [session.sessionId, session.model, session.thinking]).sort()).toEqual([
			["s-follow", sonnet, "high"],
			["s-lead", sonnet, "high"],
		]);
		// Someone at the keyboard of the other window picks another model.
		follower.desk.model = opus;
		follower.tracker.modelChanged();
		const heard = await waitFor(() => stream.events.find(event => event.type === "session" && event.session.sessionId === "s-follow" && event.session.model?.id === "claude-opus"), 5000);
		expect(heard).toMatchObject({ session: { model: opus, thinking: "high" } });
		expect(leader.desk.model).toEqual(sonnet);
	});

	test("lists a session's models from the window that runs it, to any paired device", async () => {
		const { state, base, phone } = await computer();
		const listed = await phone.list("s-follow");
		expect(listed.signed).toBe(true);
		expect(listed.body).toEqual({ sessionId: "s-follow", current: sonnet, thinking: "high", thinkingLevels: ["off", "low", "high"], models: [sonnet, opus] });
		expect((await phone.list("s-lead")).body).toMatchObject({ sessionId: "s-lead", models: [sonnet, opus] });
		const missing = await phone.list("nope");
		expect([missing.status, missing.body]).toEqual([404, { error: "unknown_session" }]);

		// A device that may not prompt reads the list, and can't change it.
		const watcher = await phoneFor(state, base, "Kitchen iPad");
		expect((await watcher.list("s-follow")).body).toMatchObject({ current: sonnet, models: [sonnet, opus] });
		expect((await watcher.change("s-follow", toOpus)).body).toEqual({ status: "rejected", sessionId: "s-follow", reason: "device_not_allowed" });
		await watcher.register();
		expect((await watcher.change("s-follow", toOpus)).body).toMatchObject({ reason: "device_not_allowed" });
	});

	test("switches the model in the window that runs the session, once", async () => {
		const { state, leader, follower, phone } = await computer();
		const body = await phone.submission("s-follow", { ...toOpus, thinking: "low" });
		const switched = await phone.send(body);
		expect(switched.signed).toBe(true);
		expect(switched.body).toMatchObject({ status: "switched", sessionId: "s-follow", model: opus, thinking: "low" });
		expect(follower.desk).toMatchObject({ model: opus, thinking: "low", notes: ["📟 Test iPhone switched the model to Opus, thinking low."] });
		expect(leader.desk).toMatchObject({ model: sonnet, thinking: "high", notes: [] });
		await waitFor(() => leader.bridge.leading?.listSessions().find(session => session.sessionId === "s-follow")?.model?.id === "claude-opus");
		expect(readAudit(state.home, 5)[0]).toMatchObject({ kind: "model", device: "Test iPhone", sessionId: "s-follow", project: "proj", outcome: "switched", model: "anthropic/claude-opus", thinking: "low" });

		// The desk moves on; a retry of the same request gets its receipt and changes nothing.
		follower.desk.model = sonnet;
		expect((await phone.send(body)).body).toEqual(switched.body);
		expect(follower.desk.model).toEqual(sonnet);

		// The leader's own session, and the thinking level alone.
		expect((await phone.change("s-lead", { thinking: "off" })).body).toMatchObject({ status: "switched", model: sonnet, thinking: "off" });
		expect(leader.desk.notes).toEqual(["📟 Test iPhone set thinking to off."]);
	});

	test("each refusal says why, and changes nothing", async () => {
		const { state, follower, phone } = await computer();
		const reason = async (response: ReturnType<typeof phone.change>) => (await response).body.reason;
		expect(await reason(phone.change("s-follow", { provider: "anthropic", modelId: "claude-nope" }))).toBe("unknown_model");
		expect(await reason(phone.change("s-follow", { provider: "openai", modelId: "gpt" }))).toBe("no_auth");
		expect(await reason(phone.change("nope", toOpus))).toBe("unknown_session");
		expect(await reason(phone.change("s-follow", toOpus, { signature: "AAAA" }))).toBe("bad_signature");
		expect(await reason(phone.change("s-follow", toOpus, { issuedAt: Date.now() - 6 * 60 * 1000 }))).toBe("bad_signature");
		// Signed for one model, sent for another.
		const signed = await phone.submission("s-follow", toOpus);
		expect(await reason(phone.send({ ...signed, modelId: "claude-sonnet" }))).toBe("bad_signature");
		expect(await reason(phone.send({ ...signed, thinking: "high" }))).toBe("bad_signature");
		state.allowPrompts("Test iPhone", false);
		expect(await reason(phone.change("s-follow", toOpus))).toBe("device_not_allowed");
		state.allowPrompts("Test iPhone", true);
		state.updateConfig({ prompts: false });
		expect(await reason(phone.change("s-follow", toOpus))).toBe("prompts_off");
		expect(follower.desk).toMatchObject({ model: sonnet, thinking: "high", notes: [] });
		expect(readAudit(state.home, 20).map(entry => entry.outcome)).toEqual(["prompts_off", "device_not_allowed", "bad_signature", "bad_signature", "bad_signature", "bad_signature", "unknown_session", "no_auth", "unknown_model"]);
	});

	test("turns away a request that names half a model, an unknown level, nothing at all, or another session", async () => {
		const { phone } = await computer();
		const bad = async (change: Parameters<typeof phone.submission>[1], sessionId?: string) => {
			const response = await phone.send(await phone.submission("s-follow", change), sessionId);
			return [response.status, response.body];
		};
		expect(await bad({ provider: "anthropic" })).toEqual([400, { error: "bad_request" }]);
		expect(await bad({ modelId: "claude-opus" })).toEqual([400, { error: "bad_request" }]);
		expect(await bad({ thinking: "ludicrous" })).toEqual([400, { error: "bad_request" }]);
		expect(await bad({})).toEqual([400, { error: "bad_request" }]);
		expect(await bad({ provider: "anthropic", modelId: "claude\nopus" })).toEqual([400, { error: "bad_request" }]);
		expect(await bad(toOpus, "s-lead")).toEqual([400, { error: "bad_request" }]);
	});

	test("a session that ended, or whose window runs an older Pied Pager, says so", async () => {
		const { state, follower, leader, phone } = await computer();
		const old = await agentWindow(state, "s-old", { models: false });
		await waitFor(() => leader.bridge.leading?.listSessions().some(session => session.sessionId === "s-old"));
		const unsupported = await phone.list("s-old");
		expect([unsupported.status, unsupported.body]).toEqual([409, { error: "not_supported" }]);
		expect((await phone.change("s-old", toOpus)).body).toEqual({ status: "rejected", sessionId: "s-old", reason: "not_supported" });
		expect(old.desk.model).toEqual(sonnet);

		follower.tracker.end();
		await waitFor(() => leader.bridge.leading?.listSessions().find(session => session.sessionId === "s-follow")?.state === "ended");
		const ended = await phone.list("s-follow");
		expect([ended.status, ended.body]).toEqual([409, { error: "session_ended" }]);
		expect((await phone.change("s-follow", toOpus)).body).toEqual({ status: "rejected", sessionId: "s-follow", reason: "session_ended" });
		// It still says what it last ran on.
		expect(leader.bridge.leading?.listSessions().find(session => session.sessionId === "s-follow")).toMatchObject({ state: "ended", model: sonnet, thinking: "high" });
	});

	test("counts against the device's prompts a minute", async () => {
		const { phone } = await computer();
		for (let index = 0; index < PROMPTS_PER_MINUTE; index++) {
			expect((await phone.change("s-lead", { thinking: index % 2 ? "low" : "off" })).body.status).toBe("switched");
		}
		const limited = (await phone.change("s-lead", { thinking: "high" })).body;
		expect(limited).toMatchObject({ status: "rejected", reason: "rate_limited" });
		expect(limited.retryAfterSeconds).toBeGreaterThan(0);
	});
});
