import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPair, Signer, uuidv7 } from "../../core/crypto";
import { Bridge } from "../../core/hub";
import { PROMPTS_PER_MINUTE, readAudit } from "../../core/prompts";
import { type CompactSubmission, compactSigningString, promptKeySigningString, stopSigningString } from "../../core/protocol";
import { RequestBook } from "../../core/requests";
import { type CompactOutcome, type CompactPort, type ModelPort, SessionStore, SessionTracker } from "../../core/sessions";
import { HostState } from "../../core/state";
import type { TranscriptEntry } from "../../core/transcript";
import { FAST_TIMING, TestDevice, testState, waitFor } from "../helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** One agent window, resting after a run, whose compaction ends when the test says (or when it is stopped). */
async function agentWindow(state: HostState, sessionId: string, options: { compaction?: boolean; models?: boolean } = {}) {
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const tracker = new SessionTracker({ store: new SessionStore(own.home), auditHome: own.home, summaryDelayMs: 5 });
	const bridge = await Bridge.create(own, book, { timing: FAST_TIMING, sessions: tracker });
	const entries: TranscriptEntry[] = [];
	const desk = { notes: [] as string[], calls: 0, finish: (_: CompactOutcome) => {} };
	const models: ModelPort = { current: () => ({ model: undefined, thinking: "high" }), thinkingLevels: () => ["high"], available: () => [], setModel: async () => "switched", setThinking: () => {} };
	const compaction: CompactPort = {
		compact: signal => {
			desk.calls += 1;
			return new Promise<CompactOutcome>(resolve => {
				desk.finish = resolve;
				signal.addEventListener("abort", () => resolve("cancelled"));
			});
		},
		percent: () => 71,
	};
	cleanup.push(() => {
		tracker.dispose();
		bridge.stop();
	});
	await bridge.start();
	const prompts = { send: async () => {}, isIdle: () => true, abort: () => {}, notify: (text: string) => void desk.notes.push(text) };
	tracker.start({
		sessionId,
		agent: "pi",
		project: "proj",
		title: () => "Work",
		entries: () => entries,
		prompts,
		...(options.models === false ? {} : { models }),
		...(options.compaction === false ? {} : { compaction }),
	});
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
	const submission = async (sessionId: string, overrides: Partial<CompactSubmission> = {}): Promise<CompactSubmission> => {
		const body = { sessionId, idempotencyKey: uuidv7(), deviceId: device.deviceId, issuedAt: Date.now(), ...overrides };
		return { ...body, signature: overrides.signature ?? (await key.sign(compactSigningString(body))) };
	};
	const send = (body: CompactSubmission, sessionId = body.sessionId) => device.call(base, "POST", `/v1/sessions/${encodeURIComponent(sessionId)}/compact`, JSON.stringify(body));
	const compact = async (sessionId: string, overrides: Partial<CompactSubmission> = {}) => send(await submission(sessionId, overrides));
	const stop = async (sessionId: string) => {
		const body = { sessionId, idempotencyKey: uuidv7(), deviceId: device.deviceId, issuedAt: Date.now() };
		return device.call(base, "POST", `/v1/sessions/${encodeURIComponent(sessionId)}/stop`, JSON.stringify({ ...body, signature: await key.sign(stopSigningString(body)) }));
	};
	const list = (sessionId: string) => device.call(base, "GET", `/v1/sessions/${encodeURIComponent(sessionId)}/models`);
	return { device, key, register, submission, send, compact, stop, list };
}

/** A leader and a follower window, and a phone that may prompt. */
async function computer() {
	const state = await testState();
	const leader = await agentWindow(state, "s-lead");
	const base = leader.bridge.urls()[0]!;
	const follower = await agentWindow(state, "s-follow");
	const listed = (sessionId: string) => leader.bridge.leading?.listSessions().find(session => session.sessionId === sessionId);
	await waitFor(() => listed("s-follow")?.state === "resting");
	const phone = await phoneFor(state, base);
	await phone.register();
	state.updateConfig({ prompts: true });
	state.allowPrompts("Test iPhone", true);
	return { state, leader, follower, base, phone, listed };
}

describe("compacting a session from a device", () => {
	test("the computer says it can, and each window says how full its session is", async () => {
		const { state, leader, base, phone } = await computer();
		expect((await phone.device.call(base, "GET", "/v1/host")).body.capabilities).toContain("compact");
		expect((await phone.list("s-follow")).body.context).toEqual({ percent: 71 });
		expect((await phone.list("s-lead")).body.context).toEqual({ percent: 71 });
		// A window that can switch models but not compact (an older Pied Pager) leaves it out.
		await agentWindow(state, "s-old", { compaction: false });
		await waitFor(() => leader.bridge.leading?.listSessions().some(session => session.sessionId === "s-old"));
		expect((await phone.list("s-old")).body).not.toHaveProperty("context");
		expect((await phone.compact("s-old")).body).toEqual({ status: "rejected", sessionId: "s-old", reason: "not_supported" });
	});

	test("compacts in the window that runs the session, once, and the phone hears how it went", async () => {
		const { state, leader, follower, base, phone, listed } = await computer();
		const stream = await phone.device.stream(base);
		cleanup.push(() => stream.close());
		await stream.next("snapshot");
		const body = await phone.submission("s-follow");
		const started = await phone.send(body);
		expect(started.signed).toBe(true);
		expect(started.body).toMatchObject({ status: "compacting", sessionId: "s-follow" });
		expect(follower.desk).toMatchObject({ calls: 1, notes: ["📟 Test iPhone is compacting this session."] });
		expect(leader.desk).toMatchObject({ calls: 0, notes: [] });
		await waitFor(() => stream.events.find(event => event.type === "session" && event.session.sessionId === "s-follow" && event.session.status === "compacting"), 5000);
		expect(listed("s-follow")).toMatchObject({ state: "working", status: "compacting" });

		// A retry of the same request gets its receipt and starts nothing; a new one is told it's busy.
		expect((await phone.send(body)).body).toEqual(started.body);
		expect((await phone.compact("s-follow")).body).toEqual({ status: "rejected", sessionId: "s-follow", reason: "busy" });
		expect(follower.desk.calls).toBe(1);

		follower.desk.finish("compacted");
		const heard = await waitFor(() => stream.events.find(event => event.type === "session" && event.session.sessionId === "s-follow" && event.session.compaction), 5000);
		expect(heard).toMatchObject({ session: { state: "resting", status: "", compaction: { outcome: "compacted" } } });
		expect(Date.parse(heard.type === "session" ? heard.session.compaction!.at : "")).toBeGreaterThanOrEqual(Date.parse(started.body.at));
		expect(readAudit(state.home, 5).filter(entry => entry.kind === "compact").map(entry => [entry.outcome, entry.device, entry.sessionId, entry.project])).toEqual([
			["compacted", "Test iPhone", "s-follow", "proj"],
			["busy", "Test iPhone", "s-follow", "proj"],
		]);

		// The leader's own session too.
		expect((await phone.compact("s-lead")).body).toMatchObject({ status: "compacting", sessionId: "s-lead" });
		expect(leader.desk.calls).toBe(1);
	});

	test("a session that is working or waiting on a question is refused with busy, and its run is left alone", async () => {
		const { state, leader, follower, phone, listed } = await computer();
		follower.tracker.runStart();
		await waitFor(() => listed("s-follow")?.state === "working");
		expect((await phone.compact("s-follow")).body).toEqual({ status: "rejected", sessionId: "s-follow", reason: "busy" });
		leader.tracker.runStart();
		leader.tracker.question("s-lead", "r-1", true);
		expect((await phone.compact("s-lead")).body).toEqual({ status: "rejected", sessionId: "s-lead", reason: "busy" });
		expect([leader.desk.calls, follower.desk.calls]).toEqual([0, 0]);
		expect(readAudit(state.home, 5).map(entry => [entry.kind, entry.outcome])).toEqual([
			["compact", "busy"],
			["compact", "busy"],
		]);
	});

	test("Stop from the phone cancels it in the window that runs it", async () => {
		const { follower, phone, listed } = await computer();
		expect((await phone.compact("s-follow")).body.status).toBe("compacting");
		await waitFor(() => listed("s-follow")?.status === "compacting");
		expect((await phone.stop("s-follow")).body).toMatchObject({ status: "stopped" });
		await waitFor(() => listed("s-follow")?.compaction);
		expect(listed("s-follow")).toMatchObject({ state: "resting", compaction: { outcome: "cancelled" } });
		expect(follower.desk.notes.at(-1)).toBe("📟 Test iPhone stopped the compaction.");
	});

	test("an agent with nothing to compact refuses at once", async () => {
		const { follower, phone, listed } = await computer();
		const asked = phone.compact("s-follow");
		await waitFor(() => follower.desk.calls === 1);
		follower.desk.finish("nothing");
		expect((await asked).body).toEqual({ status: "rejected", sessionId: "s-follow", reason: "nothing_to_compact" });
		expect(listed("s-follow")).toMatchObject({ state: "resting" });
		expect(listed("s-follow")).not.toHaveProperty("compaction");
	});

	test("each refusal says why, and starts nothing", async () => {
		const { state, follower, base, phone } = await computer();
		const reason = async (response: ReturnType<typeof phone.compact>) => (await response).body.reason;
		expect(await reason(phone.compact("nope"))).toBe("unknown_session");
		expect(await reason(phone.compact("s-follow", { signature: "AAAA" }))).toBe("bad_signature");
		expect(await reason(phone.compact("s-follow", { issuedAt: Date.now() - 6 * 60 * 1000 }))).toBe("bad_signature");
		// Signed as a Stop, sent as a compaction.
		const stopBody = { sessionId: "s-follow", idempotencyKey: uuidv7(), deviceId: phone.device.deviceId, issuedAt: Date.now() };
		expect(await reason(phone.send({ ...stopBody, signature: await phone.key.sign(stopSigningString(stopBody)) }))).toBe("bad_signature");
		// A device that may not prompt can't compact, with or without a key.
		const watcher = await phoneFor(state, base, "Kitchen iPad");
		expect(await reason(watcher.compact("s-follow"))).toBe("device_not_allowed");
		await watcher.register();
		expect(await reason(watcher.compact("s-follow"))).toBe("device_not_allowed");
		state.allowPrompts("Test iPhone", false);
		expect(await reason(phone.compact("s-follow"))).toBe("device_not_allowed");
		state.allowPrompts("Test iPhone", true);
		state.updateConfig({ prompts: false });
		expect(await reason(phone.compact("s-follow"))).toBe("prompts_off");
		expect(follower.desk).toMatchObject({ calls: 0, notes: [] });
		expect(readAudit(state.home, 20).filter(entry => entry.kind === "compact").map(entry => entry.outcome)).toEqual([
			"prompts_off",
			"device_not_allowed",
			"device_not_allowed",
			"device_not_allowed",
			"bad_signature",
			"bad_signature",
			"bad_signature",
			"unknown_session",
		]);
	});

	test("turns away a malformed request, or one sent for another session", async () => {
		const { base, phone } = await computer();
		const sent = await phone.send(await phone.submission("s-follow"), "s-lead");
		expect([sent.status, sent.body]).toEqual([400, { error: "bad_request" }]);
		const empty = await phone.device.call(base, "POST", "/v1/sessions/s-follow/compact", "{}");
		expect([empty.status, empty.body]).toEqual([400, { error: "bad_request" }]);
	});

	test("a session that ended says so, and a window from before models says not supported", async () => {
		const { state, leader, follower, phone, listed } = await computer();
		const old = await agentWindow(state, "s-older", { models: false, compaction: false });
		await waitFor(() => listed("s-older"));
		expect((await phone.compact("s-older")).body).toEqual({ status: "rejected", sessionId: "s-older", reason: "not_supported" });
		expect(old.desk.calls).toBe(0);
		follower.tracker.end();
		await waitFor(() => listed("s-follow")?.state === "ended");
		expect((await phone.compact("s-follow")).body).toEqual({ status: "rejected", sessionId: "s-follow", reason: "session_ended" });
		expect(leader.desk.calls).toBe(0);
	});

	test("counts against the device's prompts a minute", async () => {
		const { leader, phone } = await computer();
		for (let index = 0; index < PROMPTS_PER_MINUTE; index++) {
			const asked = phone.compact("s-lead");
			await waitFor(() => leader.desk.calls === index + 1);
			leader.desk.finish("nothing");
			expect((await asked).body.reason).toBe("nothing_to_compact");
		}
		const limited = (await phone.compact("s-lead")).body;
		expect(limited).toMatchObject({ status: "rejected", reason: "rate_limited" });
		expect(limited.retryAfterSeconds).toBeGreaterThan(0);
	});
});
