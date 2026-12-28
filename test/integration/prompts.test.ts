import { deviceLabel } from "../../core/state";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { generateKeyPair, sha256Hex, Signer, uuidv7 } from "../../core/crypto";
import { Bridge } from "../../core/hub";
import { readAudit } from "../../core/prompts";
import {
	type PromptDelivery,
	type PromptSubmission,
	promptKeySigningString,
	promptSigningString,
	stopSigningString,
	type WireSession,
} from "../../core/protocol";
import { RequestBook } from "../../core/requests";
import { type PromptPort, SessionStore, SessionTracker } from "../../core/sessions";
import { HostState } from "../../core/state";
import type { TranscriptEntry } from "../../core/transcript";
import { parseAsk } from "../../omp/form";
import { FAST_TIMING, FORM, TestDevice, testState, waitFor } from "../helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** An agent that records what it was handed. */
function fakeAgent() {
	const agent = {
		sent: [] as { text: string; deliverAs: PromptDelivery }[],
		notes: [] as string[],
		idle: true,
		aborted: 0,
		refuse: false,
		port: undefined as unknown as PromptPort,
	};
	agent.port = {
		send: async (text, deliverAs) => {
			if (agent.refuse) throw new Error("dropped");
			agent.sent.push({ text, deliverAs });
		},
		isIdle: () => agent.idle,
		abort: () => {
			agent.aborted++;
		},
		notify: text => {
			agent.notes.push(text);
		},
	};
	return agent;
}

/** One agent window whose session takes prompts (or doesn't, like an older Pied Pager). */
async function agentWindow(state: HostState, sessionId: string, options: { prompts?: boolean } = {}) {
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const tracker = new SessionTracker({ store: new SessionStore(own.home), auditHome: own.home, summaryDelayMs: 5 });
	book.subscribe(request => tracker.question(request.origin.sessionId, request.requestId, request.state === "open"));
	const bridge = await Bridge.create(own, book, { timing: FAST_TIMING, sessions: tracker });
	const entries: TranscriptEntry[] = [];
	const agent = fakeAgent();
	cleanup.push(() => {
		tracker.dispose();
		bridge.stop();
	});
	await bridge.start();
	tracker.start({ sessionId, agent: "omp", project: "proj", title: () => "Work", entries: () => entries, ...(options.prompts === false ? {} : { prompts: agent.port }) });
	let turn = 0;
	const run = (prompt: string, reply: string) => {
		turn++;
		entries.push({ type: "message", id: `${sessionId}-u${turn}`, timestamp: new Date().toISOString(), message: { role: "user", content: prompt } });
		tracker.runStart();
		entries.push({ type: "message", id: `${sessionId}-a${turn}`, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: reply }] } });
		tracker.runEnd();
	};
	run("First", "Done.");
	return { state: own, book, bridge, tracker, agent, run };
}

/** A paired device that also holds a prompt key (on an iPhone it lives behind Face ID). */
async function promptingDevice(state: HostState, base: string, name = "Test iPhone") {
	const device = await TestDevice.create(name);
	const { code } = state.createPairingCode();
	expect((await device.pair(base, state.config.hostId, code)).status).toBe(200);
	const pair = await generateKeyPair();
	const key = await Signer.from(pair);
	const register = async (signer = key, publicKey = pair.publicKey) =>
		device.call(base, "POST", "/v1/prompt-key", JSON.stringify({ publicKey, proof: await signer.sign(promptKeySigningString(state.config.hostId, device.deviceId, publicKey)) }));
	const submission = async (sessionId: string, text: string, overrides: Partial<PromptSubmission> = {}, signer = key): Promise<PromptSubmission> => {
		const base = { sessionId, deliverAs: "followUp" as PromptDelivery, idempotencyKey: uuidv7(), deviceId: device.deviceId, issuedAt: Date.now(), ...overrides };
		return { ...base, text, signature: await signer.sign(promptSigningString(base, sha256Hex(text))), ...("signature" in overrides ? { signature: overrides.signature! } : {}) };
	};
	const prompt = async (sessionId: string, text: string, overrides: Partial<PromptSubmission> = {}, signer = key) =>
		device.call(base, "POST", "/v1/prompts", JSON.stringify(await submission(sessionId, text, overrides, signer)));
	const stop = async (sessionId: string, idempotencyKey = uuidv7()) => {
		const body = { sessionId, idempotencyKey, deviceId: device.deviceId, issuedAt: Date.now() };
		return device.call(base, "POST", `/v1/sessions/${sessionId}/stop`, JSON.stringify({ ...body, signature: await key.sign(stopSigningString(body)) }));
	};
	return { device, key, register, submission, prompt, stop };
}

describe("prompts from devices", () => {
	test("needs prompts on, an allowed device and its prompt key; then reaches the session's window once", async () => {
		const state = await testState();
		const leader = await agentWindow(state, "s-lead");
		const base = leader.bridge.urls()[0]!;
		const follower = await agentWindow(state, "s-follow");
		await waitFor(() => follower.bridge.status().role === "follower" && follower.bridge.urls().length > 0);
		await waitFor(() => leader.bridge.leading?.listSessions().find(session => session.sessionId === "s-follow")?.canPrompt);
		const phone = await promptingDevice(state, base);

		expect((await phone.device.call(base, "GET", "/v1/host")).body.capabilities).toContain("prompts");
		const stream = await phone.device.stream(base);
		cleanup.push(() => stream.close());
		const snapshot = await stream.next("snapshot");
		expect(snapshot.type === "snapshot" && snapshot.prompting).toEqual({ on: false, allowed: false, keyRegistered: false, label: "Test iPhone" });

		// Pairing alone can't prompt.
		expect((await phone.prompt("s-follow", "Run the tests")).body).toMatchObject({ status: "rejected", reason: "prompts_off" });
		const registered = await phone.register();
		expect(registered.signed).toBe(true);
		expect(registered.body).toEqual({ on: false, allowed: false, keyRegistered: true, label: "Test iPhone" });
		state.updateConfig({ prompts: true });
		expect((await phone.prompt("s-follow", "Run the tests")).body).toMatchObject({ status: "rejected", reason: "device_not_allowed" });

		// `/pager allow` in any window reaches the device's stream.
		state.allowPrompts("Test iPhone", true);
		const granted = await waitFor(() => stream.events.find(event => event.type === "prompting" && event.prompting.allowed), 5000);
		expect(granted).toEqual({ type: "prompting", prompting: { on: true, allowed: true, keyRegistered: true, label: "Test iPhone" } });

		const submission = await phone.submission("s-follow", "Run the tests, then fix what fails");
		const sent = await phone.device.call(base, "POST", "/v1/prompts", JSON.stringify(submission));
		expect(sent.signed).toBe(true);
		expect(sent.body).toMatchObject({ status: "started", sessionId: "s-follow", idempotencyKey: submission.idempotencyKey });
		expect(follower.agent.sent).toEqual([{ text: "Run the tests, then fix what fails", deliverAs: "followUp" }]);
		expect(follower.agent.notes).toEqual(["📟 Prompt from Test iPhone: Run the tests, then fix what fails"]);
		expect(leader.agent.sent).toEqual([]);

		// A retry of the same prompt gets the same receipt and never reaches the agent twice.
		const retry = await phone.device.call(base, "POST", "/v1/prompts", JSON.stringify(submission));
		expect(retry.body).toEqual(sent.body);
		expect(follower.agent.sent.length).toBe(1);

		// Its turn says where it came from.
		follower.run("Run the tests, then fix what fails", "All green.");
		const turns = await phone.device.call(base, "GET", "/v1/sessions/s-follow/turns");
		expect(turns.body.turns[0]).toMatchObject({ prompt: "Run the tests, then fix what fails", from: { kind: "device", deviceName: "Test iPhone" } });
		expect(turns.body.turns[1]).toMatchObject({ prompt: "First", from: { kind: "local" } });

		const audit = readAudit(state.home, 10);
		expect(audit[0]).toMatchObject({ kind: "prompt", device: "Test iPhone", sessionId: "s-follow", project: "proj", outcome: "started", text: "Run the tests, then fix what fails" });
		expect(audit.slice(1).map(entry => entry.outcome)).toEqual(["device_not_allowed", "prompts_off"]);
		expect(fs.statSync(path.join(state.home, "audit.jsonl")).mode & 0o777).toBe(0o600);
		expect(stream.badSignatures).toBe(0);
	});

	test("refuses forged, stale, oversized and misdirected prompts", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);

		// Signed with the pairing key, which needs no Face ID: not good enough.
		const pairingSigner = (phone.device as unknown as { signer: Signer }).signer;
		expect((await phone.prompt("s-1", "hi", {}, pairingSigner)).body).toMatchObject({ reason: "bad_signature" });
		expect((await phone.prompt("s-1", "hi", { issuedAt: Date.now() - 6 * 60 * 1000 })).body).toMatchObject({ reason: "bad_signature" });
		// A text other than the one signed.
		const signed = await phone.submission("s-1", "ls");
		expect((await phone.device.call(base, "POST", "/v1/prompts", JSON.stringify({ ...signed, text: "rm -rf ~" }))).body).toMatchObject({ reason: "bad_signature" });
		// Another device's id in the body.
		expect((await phone.prompt("s-1", "hi", { deviceId: "someone-else" })).body).toMatchObject({ reason: "bad_signature" });
		expect((await phone.prompt("s-1", "   ")).body).toMatchObject({ reason: "empty" });
		expect((await phone.prompt("s-1", "x".repeat(8001))).body).toMatchObject({ reason: "too_long" });
		expect((await phone.prompt("nope", "hi")).body).toMatchObject({ reason: "unknown_session" });
		expect((await phone.device.call(base, "POST", "/v1/prompts", "{}")).status).toBe(400);
		expect(window.agent.sent).toEqual([]);

		// While it asks a question, the question comes first.
		window.book.publish({ question: parseAsk(FORM)!, toolCallId: "t", sessionId: "s-1", project: "proj", subagent: false, expiresAt: null }, () => {});
		await waitFor(() => window.bridge.leading?.listSessions()[0]?.state === "waiting");
		expect((await phone.prompt("s-1", "hi")).body).toMatchObject({ reason: "waiting_on_question" });
	});

	test("a slash command or shell escape arrives as plain words", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);
		expect((await phone.prompt("s-1", "/pager prompts off")).body.status).toBe("started");
		expect((await phone.prompt("s-1", "!rm -rf ~")).body.status).toBe("started");
		// The port gets the text as is; both harnesses' sendUserMessage never expands it.
		expect(window.agent.sent.map(sent => sent.text)).toEqual(["/pager prompts off", "!rm -rf ~"]);
		expect(state.promptsOn()).toBe(true);
	});

	test("queues behind a run that is going, and counts them on the session", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);
		window.agent.idle = false;
		window.tracker.runStart();
		{ const r = await phone.prompt("s-1", "Then update the docs"); expect(r.body).toMatchObject({ status: "queued" }); }
		expect(window.bridge.leading?.listSessions()[0]).toMatchObject({ state: "working", queued: 1 });
		expect((await phone.prompt("s-1", "Stop and look at this", { deliverAs: "steer" })).body.status).toBe("queued");
		expect(window.agent.sent.map(sent => sent.deliverAs)).toEqual(["followUp", "steer"]);
		expect(window.agent.notes.at(-1)).toBe("📟 Prompt from Test iPhone (interrupting): Stop and look at this");
		window.tracker.runEnd();
		expect(window.bridge.leading?.listSessions()[0]?.queued).toBe(0);
	});

	test("an agent that refuses the prompt says dropped", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);
		window.agent.refuse = true;
		expect((await phone.prompt("s-1", "hi")).body).toMatchObject({ status: "rejected", reason: "dropped" });
	});

	test("stops a run from the phone", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		expect((await phone.stop("s-1")).body).toMatchObject({ status: "rejected", reason: "device_not_allowed" });
		state.allowPrompts("Test iPhone", true);
		expect((await phone.stop("s-1")).body).toMatchObject({ status: "idle" });
		window.agent.idle = false;
		expect((await phone.stop("s-1")).body).toMatchObject({ status: "stopped" });
		expect(window.agent.aborted).toBe(1);
		expect(window.agent.notes.at(-1)).toBe("📟 Test iPhone stopped this run.");

		// A retried stop gets the first answer and leaves a run started since alone.
		const key = uuidv7();
		expect((await phone.stop("s-1", key)).body).toMatchObject({ status: "stopped" });
		expect((await phone.stop("s-1", key)).body).toMatchObject({ status: "stopped" });
		expect(window.agent.aborted).toBe(2);
	});

	test("a retry that overlaps the first delivery shares it", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const prompt = { text: "Ship it", deliverAs: "followUp" as const, idempotencyKey: uuidv7(), deviceId: "d-1", deviceName: "Test iPhone" };
		const [first, second] = await Promise.all([window.tracker.prompt("s-1", prompt), window.tracker.prompt("s-1", prompt)]);
		expect(first).toEqual(second);
		expect(window.agent.sent.map(sent => sent.text)).toEqual(["Ship it"]);
	});

	test("the same words typed just before a device prompt stay the keyboard's", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		window.run("continue", "Carrying on.");
		const prompt = { text: "continue", deliverAs: "followUp" as const, idempotencyKey: uuidv7(), deviceId: "d-1", deviceName: "Test iPhone" };
		expect((await window.tracker.prompt("s-1", prompt)).status).toBe("started");
		window.run("continue", "Still going.");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		const turns = await phone.device.call(base, "GET", "/v1/sessions/s-1/turns");
		expect(turns.body.turns.map((turn: { reply: string; from: { kind: string } }) => [turn.reply, turn.from.kind])).toEqual([
			["Still going.", "device"],
			["Carrying on.", "local"],
			["Done.", "local"],
		]);
	});

	test("limits how fast one device can prompt", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);
		for (let index = 0; index < 10; index++) expect((await phone.prompt("s-1", `go ${index}`)).body.status).toBe("started");
		const limited = await phone.prompt("s-1", "one more");
		expect(limited.body).toMatchObject({ status: "rejected", reason: "rate_limited" });
		expect(limited.body.retryAfterSeconds).toBeGreaterThan(0);
		expect(window.agent.sent.length).toBe(10);
	});

	test("a new prompt key or pairing again needs /pager allow again", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);
		// The same key again changes nothing.
		expect((await phone.register()).body).toEqual({ on: true, allowed: true, keyRegistered: true, label: "Test iPhone" });
		const other = await generateKeyPair();
		const swapped = await phone.register(await Signer.from(other), other.publicKey);
		expect(swapped.body).toEqual({ on: true, allowed: false, keyRegistered: true, label: "Test iPhone" });
		// A key the device can't prove it holds is refused.
		expect((await phone.register(phone.key, other.publicKey)).status).toBe(400);

		state.allowPrompts("Test iPhone", true);
		expect(state.device(phone.device.deviceId)?.prompts?.allowed).toBe(true);
		const { code } = state.createPairingCode();
		expect((await phone.device.pair(base, state.config.hostId, code)).status).toBe(200);
		expect(state.device(phone.device.deviceId)?.prompts).toBeUndefined();
	});

	test("a window running an older Pied Pager lists its session as one that can't be prompted", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-old", { prompts: false });
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);
		const list = await phone.device.call(base, "GET", "/v1/sessions");
		expect(list.body.sessions.find((session: WireSession) => session.sessionId === "s-old")).toMatchObject({ canPrompt: false });
		expect((await phone.prompt("s-old", "hi")).body).toMatchObject({ reason: "not_supported" });
	});

	test("prompts off stops every device at once and keeps who was allowed", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base);
		await phone.register();
		state.allowPrompts("Test iPhone", true);
		state.updateConfig({ prompts: false });
		expect((await phone.prompt("s-1", "hi")).body).toMatchObject({ reason: "prompts_off" });
		state.updateConfig({ prompts: true });
		expect((await phone.prompt("s-1", "hi")).body.status).toBe("started");
	});

	test("allowing by a name two devices share changes neither", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base, "iPhone 17 Pro");
		const twin = await promptingDevice(state, base, "iPhone 17 Pro");
		await twin.register();
		const tried = state.allowPrompts("iphone 17 pro", true);
		expect(tried.changed).toEqual([]);
		expect(tried.ambiguous.map(device => device.deviceId).sort()).toEqual([phone.device.deviceId, twin.device.deviceId].sort());
		expect((await twin.prompt("s-1", "hi")).body).toMatchObject({ reason: "device_not_allowed" });
		// Ids made moments apart can share their first 8 characters; the label grows until it tells them apart.
		const label = deviceLabel(state.device(phone.device.deviceId)!, state.devices());
		expect(label).toStartWith("iPhone 17 Pro (");
		expect(state.allowPrompts(label, true).changed.map(device => device.deviceId)).toEqual([phone.device.deviceId]);
		expect((await twin.prompt("s-1", "hi")).body).toMatchObject({ reason: "device_not_allowed" });
	});

	test("each device is told the label /pager allow knows it by, and when a twin changes it", async () => {
		const state = await testState({ prompts: true });
		const window = await agentWindow(state, "s-1");
		const base = window.bridge.urls()[0]!;
		const phone = await promptingDevice(state, base, "iPhone");
		const stream = await phone.device.stream(base);
		cleanup.push(() => stream.close());
		const snapshot = await stream.next("snapshot");
		// Alone, its name is enough.
		expect(snapshot.type === "snapshot" && snapshot.prompting?.label).toBe("iPhone");

		// A second "iPhone" pairs: the first one's command would now fit both, so its label grows an id start.
		const twin = await promptingDevice(state, base, "iPhone");
		const relabelled = await waitFor(() => stream.events.find(event => event.type === "prompting" && event.prompting.label !== "iPhone"), 5000);
		const label = relabelled?.type === "prompting" ? relabelled.prompting.label! : "";
		expect(label).toBe(deviceLabel(state.device(phone.device.deviceId)!, state.devices()));
		expect(label).toStartWith("iPhone (");
		// The label the device was told picks it and leaves its twin alone.
		expect(state.allowPrompts(label, true).changed.map(device => device.deviceId)).toEqual([phone.device.deviceId]);
		expect((await twin.register()).body).toMatchObject({ allowed: false });
		// So does the form the app writes for a host that sends no label: the name and the first 8 of the id,
		// whenever those 8 tell the two apart (the app's ids are random; these test ids start with the time).
		const fallback = `iPhone (${twin.device.deviceId.slice(0, 8)})`;
		const picked = state.allowPrompts(fallback, true);
		if (phone.device.deviceId.startsWith(twin.device.deviceId.slice(0, 8))) expect(picked.ambiguous.length).toBe(2);
		else expect(picked.changed.map(device => device.deviceId)).toEqual([twin.device.deviceId]);
	});
});
