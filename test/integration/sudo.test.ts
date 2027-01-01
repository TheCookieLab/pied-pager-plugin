/**
 * Remote Sudo from the module's socket to the phone and back, across agent windows. A stand-in plays the
 * module inside sudo, except in the last test, which runs the real one (test/sudo/harness.c). Nothing touches
 * the real sudo.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { generateKeyPair, Signer, toBase64 } from "../../core/crypto";
import { Bridge } from "../../core/hub";
import { readAudit } from "../../core/prompts";
import { type HostEvent, type PendingRequest, sudoKeySigningString, type SudoPrompt } from "../../core/protocol";
import { RequestBook } from "../../core/requests";
import { SessionStore, SessionTracker } from "../../core/sessions";
import { HostState } from "../../core/state";
import { keyHex, runningSteps, sudoKeyId, type SudoResult, sudoSocketPath, type SudoSystem } from "../../core/sudo";
import { FAST_TIMING, TestDevice, testState, waitFor } from "../helpers";
import { CREDENTIALS, fakeSender, RELAY, TARGET } from "../push-fixtures";
import { decodeSudoMessage, encodeSudoMessage, type SudoMessage } from "../sudo/message";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	runningSteps.clear("s-leader");
	runningSteps.clear("s-follower");
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const UID = 501;
const COMMAND = "sudo rm -rf /opt/secret-thing";
const LEADER = 1000;
const FOLLOWER = 2000;
/** Who started whom: each window's shell, and a sudo under it. 3001 belongs to no window. */
const PARENTS = new Map([[LEADER, 500], [1001, LEADER], [1002, 1001], [FOLLOWER, 500], [2001, FOLLOWER], [2002, 2001], [3001, 500], [500, 1]]);

let state: HostState;
let settingsFile: string;
let system: Partial<SudoSystem>;
beforeEach(async () => {
	state = await testState({ sudo: true });
	settingsFile = path.join(state.home, "sudo.conf");
	system = { supported: true, settingsFile, uid: UID, parents: async () => PARENTS };
});

/** What the setup command writes once the person ran it. */
function install(publicKey: string, change: (text: string) => string = text => text, uid = UID): void {
	fs.writeFileSync(settingsFile, change(`pied-pager-sudo 1\nuser ${uid}\nhost ${state.config.hostId}\nname Test Mac\nsocket ${sudoSocketPath(state.home)}\nkey ${keyHex(publicKey)}\n`));
}

async function agentWindow(name: string, pid: number, options: { sudo?: Partial<SudoSystem>; pushSender?: ReturnType<typeof fakeSender>["factory"] } = {}) {
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const tracker = new SessionTracker({ store: new SessionStore(own.home), summaryDelayMs: 5 });
	book.subscribe(request => tracker.question(request.origin.sessionId, request.requestId, request.state === "open"));
	const bridge = await Bridge.create(own, book, { timing: FAST_TIMING, sessions: tracker, pushSender: options.pushSender ?? fakeSender().factory, sudo: { ...system, pid, ...options.sudo } });
	const results: SudoResult[] = [];
	bridge.onSudo(result => void results.push(result));
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		tracker.end();
		book.endAll();
		bridge.stop();
	};
	cleanup.push(close);
	await bridge.start();
	tracker.start({ sessionId: `s-${name}`, agent: "omp", project: `${name}-project`, title: () => name, entries: () => [] });
	tracker.runStart();
	return { book, tracker, bridge, results, close };
}

/** A paired iPhone with a sudo key it registered. */
async function phoneWithKey(base: string, name = "Test iPhone") {
	const phone = await TestDevice.create(name);
	expect((await phone.pair(base, state.config.hostId, state.createPairingCode().code)).status).toBe(200);
	const pair = await generateKeyPair();
	const signer = await Signer.from(pair);
	const register = async (change: object = {}) =>
		phone.call(base, "POST", "/v1/sudo-key", JSON.stringify({ publicKey: pair.publicKey, proof: await signer.sign(sudoKeySigningString(state.config.hostId, phone.deviceId, pair.publicKey)), ...change }));
	const key = await crypto.subtle.importKey("jwk", pair.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	const sign = async (bytes: Uint8Array) => toBase64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new Uint8Array(bytes)));
	return { phone, publicKey: pair.publicKey, register, sign };
}

async function openStream(phone: TestDevice, base: string, query = "?sudo=1") {
	const stream = await phone.stream(base, query);
	cleanup.push(() => stream.close());
	await stream.next("snapshot");
	return stream;
}

type SudoRequest = PendingRequest & { sudo: SudoPrompt };
function sudoRequest(events: readonly HostEvent[], after = 0): Promise<SudoRequest> {
	return waitFor(() => {
		const event = events.slice(after).find(found => found.type === "request" && found.request.kind === "sudo");
		return event?.type === "request" ? (event.request as SudoRequest) : undefined;
	});
}
const closedAs = (events: readonly HostEvent[], requestId: string) =>
	waitFor(() => {
		const event = events.find(found => found.type === "closed" && found.request.requestId === requestId);
		return event?.type === "closed" ? event.request.state : undefined;
	});

function sudoMessage(change: Partial<SudoMessage> = {}): Buffer {
	const now = Date.now();
	return encodeSudoMessage({
		nonce: randomBytes(32),
		hostId: state.config.hostId,
		hostName: "Test Mac",
		uid: UID,
		user: "tester",
		service: "sudo",
		folder: "/tmp",
		issuedAt: now,
		expiresAt: now + 120_000,
		input: "null",
		environment: { PATH: "/usr/bin" },
		args: COMMAND.split(" ").map(arg => Buffer.from(arg)),
		...change,
	});
}

function frame(message: Buffer, pid: number): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(message.length + 4);
	head.writeUInt32BE(pid, 4);
	return Buffer.concat([head, message]);
}

/** Connects the way the module does. `records` are the 65-byte replies, `done` settles once the other side hung up. */
function askAs(pid: number, message = sudoMessage(), bytes = frame(message, pid)) {
	let data = Buffer.alloc(0);
	const socket = net.connect(sudoSocketPath(state.home));
	cleanup.push(() => void socket.destroy());
	let hungUp = false;
	socket.on("error", () => (hungUp = true));
	socket.on("data", (chunk: Buffer) => (data = Buffer.concat([data, chunk])));
	socket.on("close", () => (hungUp = true));
	socket.on("connect", () => socket.write(bytes));
	const statuses = () => Array.from({ length: Math.floor(data.length / 65) }, (_, i) => data[i * 65]!);
	return {
		message,
		statuses,
		asking: () => waitFor(() => statuses()[0] === 2),
		done: async () => {
			await waitFor(() => hungUp);
			expect(data.length % 65).toBe(0);
			return { statuses: statuses(), signature: data.subarray(-64) };
		},
		hangUp: () => socket.destroy(),
	};
}

/** One window that leads, one that follows, and an iPhone sudo trusts. */
async function setup() {
	const leader = await agentWindow("leader", LEADER);
	const follower = await agentWindow("follower", FOLLOWER);
	const base = leader.bridge.urls()[0]!;
	const device = await phoneWithKey(base);
	expect((await device.register()).body).toEqual({ registered: true, on: false });
	install(device.publicKey);
	const stream = await openStream(device.phone, base);
	await waitFor(() => leader.bridge.leading!.listSessions().length === 2);
	return { leader, follower, base, ...device, stream };
}

describe("a sudo from an agent window", () => {
	for (const [name, pid] of [["leader", 1002], ["follower", 2002]] as const) {
		test(`reaches the phone through the ${name}, and the signature gets back`, async () => {
			const windows = await setup();
			const { base, phone, sign, stream, publicKey } = windows;
			runningSteps.start(`s-${name}`, { toolCallId: "call-7", toolName: "bash", args: { command: `cd /tmp && ${COMMAND}` } });
			const sudo = askAs(pid);
			await sudo.asking();
			const request = await sudoRequest(stream.events);
			expect(request).toMatchObject({ kind: "sudo", revision: 1, toolCallId: "call-7", origin: { sessionId: `s-${name}`, project: `${name}-project`, subagent: false }, form: { context: [], fields: [], cards: [] } });
			expect(request.sudo).toEqual({ message: sudo.message.toString("base64"), keyId: sudoKeyId(publicKey), step: `cd /tmp && ${COMMAND}`, expiresAt: expect.any(String) });
			expect(request.expiresAt).toBe(request.sudo.expiresAt);
			const left = Date.parse(request.sudo.expiresAt) - Date.now();
			expect(left).toBeGreaterThan(110_000);
			expect(left).toBeLessThan(120_000);
			await waitFor(() => windows.leader.bridge.leading!.listSessions().find(session => session.sessionId === `s-${name}`)?.state === "waiting");

			const signature = await sign(Buffer.from(request.sudo.message, "base64"));
			expect(await phone.answer(base, request.requestId, 1, { choice: "approve", signature })).toMatchObject({ status: "accepted" });
			const { statuses, signature: got } = await sudo.done();
			expect(statuses).toEqual([2, 1]);
			expect(got.toString("base64")).toBe(signature);
			expect(await closedAs(stream.events, request.requestId)).toBe("accepted");
			expect(windows[name].results).toMatchObject([{ outcome: "approved", device: { name: "Test iPhone" }, sessionId: `s-${name}`, project: `${name}-project` }]);
			expect(stream.badSignatures).toBe(0);
		});
	}

	test("a signature that isn't right leaves the request open, and denying ends it", async () => {
		const { base, phone, sign, stream, leader } = await setup();
		const other = await phoneWithKey(base, "Other iPhone");
		await other.register();
		const sudo = askAs(1002);
		const { requestId, sudo: prompt } = await sudoRequest(stream.events);
		const message = Buffer.from(prompt.message, "base64");
		for (const answer of [
			{ choice: "approve" },
			{ choice: "approve", signature: "" },
			{ choice: "approve", signature: toBase64(randomBytes(64)) },
			{ choice: "approve", signature: await sign(sudoMessage()) },
			{ choice: "approve", signature: await other.sign(message) },
			{ choice: "yes", signature: await sign(message) },
			{},
			"approve",
			null,
		]) {
			expect(await phone.answer(base, requestId, 1, answer)).toMatchObject({ status: "rejected", reason: "invalid_answer" });
		}
		// A phone sudo doesn't trust can't approve, not even with its own valid signature. It can say no.
		expect(await other.phone.answer(base, requestId, 1, { choice: "approve", signature: await other.sign(message) })).toMatchObject({ status: "rejected", reason: "invalid_answer" });
		expect(sudo.statuses()).toEqual([2]);
		expect(await other.phone.answer(base, requestId, 1, { choice: "deny" })).toMatchObject({ status: "accepted" });
		expect((await sudo.done()).statuses).toEqual([2, 0]);
		expect(leader.results.map(result => [result.outcome, result.device?.name])).toEqual([["denied", "Other iPhone"]]);
	});

	test("one at a time per window, and two denials in a row buy some quiet", async () => {
		const { base, phone, sign, stream } = await setup();
		const first = askAs(1002);
		await first.asking();
		expect((await askAs(1001).done()).statuses).toEqual([0]);
		// The other window has its own.
		const elsewhere = askAs(2002);
		await elsewhere.asking();
		elsewhere.hangUp();

		const answer = async (sudo: ReturnType<typeof askAs>, choice: "approve" | "deny") => {
			const request = await waitFor(() => stream.events.flatMap(event => (event.type === "request" && event.request.sudo?.message === sudo.message.toString("base64") ? [event.request] : []))[0]);
			await phone.answer(base, request.requestId, 1, { choice, ...(choice === "approve" ? { signature: await sign(sudo.message) } : {}) });
			return (await sudo.done()).statuses;
		};
		expect(await answer(first, "deny")).toEqual([2, 0]);
		expect(await answer(askAs(1002), "approve")).toEqual([2, 1]);
		expect(await answer(askAs(1002), "deny")).toEqual([2, 0]);
		expect(await answer(askAs(1002), "deny")).toEqual([2, 0]);
		expect((await askAs(1002).done()).statuses).toEqual([0]);
	});

	test("is withdrawn when sudo hangs up, runs out of time, or its window goes", async () => {
		const { stream, follower, leader } = await setup();
		for (const pid of [1002, 2002]) {
			const after = stream.events.length;
			const sudo = askAs(pid);
			const request = await sudoRequest(stream.events, after);
			sudo.hangUp();
			expect(await closedAs(stream.events, request.requestId)).toBe("cancelled");
		}
		expect(leader.results.map(result => result.outcome)).toEqual(["withdrawn"]);
		expect(follower.results.map(result => result.outcome)).toEqual(["withdrawn"]);

		let after = stream.events.length;
		const late = askAs(2002, sudoMessage({ expiresAt: Date.now() + 1300 }));
		const expired = await sudoRequest(stream.events, after);
		expect((await late.done()).statuses).toEqual([2, 0]);
		expect(await closedAs(stream.events, expired.requestId)).toBe("expired");

		after = stream.events.length;
		const orphan = askAs(2002);
		const last = await sudoRequest(stream.events, after);
		follower.close();
		expect((await orphan.done()).statuses).toEqual([2, 0]);
		expect(await closedAs(stream.events, last.requestId)).toBe("session_ended");
	});

	test("when the leading window closes, its sudos end and the next leader listens", async () => {
		const { leader, follower } = await setup();
		const sudo = askAs(2002);
		await sudo.asking();
		leader.close();
		expect((await sudo.done()).statuses.at(-1)).not.toBe(1);
		await waitFor(() => follower.bridge.leading);
		await waitFor(() => follower.results.length === 1);
		expect(follower.book.open()).toEqual([]);
		await waitFor(() => fs.existsSync(sudoSocketPath(state.home)));
		expect(fs.statSync(sudoSocketPath(state.home)).mode & 0o777).toBe(0o600);
	});
});

describe("sudo goes straight to the password", () => {
	const refused = async (pid = 1002, message?: Buffer, bytes?: Buffer) => {
		const started = Date.now();
		expect((await askAs(pid, message, bytes).done()).statuses).toEqual([0]);
		expect(Date.now() - started).toBeLessThan(500);
	};

	test("for a sudo no agent window started, and for bytes that aren't this Mac's sudo", async () => {
		const { stream } = await setup();
		// A person's own terminal, a process nobody knows, and a window itself.
		for (const pid of [3001, 4242, 0, LEADER]) await refused(pid);
		const good = sudoMessage();
		const hostile = [
			sudoMessage({ hostId: "someone-else" }),
			sudoMessage({ uid: UID + 1 }),
			sudoMessage({ expiresAt: Date.now() - 1 }),
			sudoMessage({ service: "su" }),
			sudoMessage({ input: "magic" }),
			sudoMessage({ nonce: randomBytes(31) }),
			sudoMessage({ args: [] }),
			good.subarray(0, -1),
			Buffer.concat([good, Buffer.from([0])]),
			Buffer.concat([good, Buffer.alloc(4)]),
			Buffer.from("PP1-sudo\n"),
			randomBytes(400),
		];
		for (const message of hostile) await refused(1002, message);
		await refused(1002, good, Buffer.concat([frame(good, 1002), Buffer.from("more")]));
		await refused(1002, good, Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), good]));
		await refused(1002, good, Buffer.alloc(8));
		expect(stream.events.some(event => event.type === "request")).toBe(false);
		// And after all that, a real one still gets through.
		await askAs(1002).asking();
	});

	test("a sender that never finishes is hung up on", async () => {
		await setup();
		expect((await askAs(1002, undefined, Buffer.from([0, 0])).done()).statuses).toEqual([0]);
	});

	test("without a phone that can be asked, or a key sudo trusts", async () => {
		const { stream, base, phone, publicKey, register } = await setup();
		const stranger = (await generateKeyPair()).publicKey;
		install(stranger);
		await refused();
		install(publicKey, text => text.replace(state.config.hostId, "another-host"));
		await refused();
		install(publicKey, text => text, UID + 1);
		await refused();
		install(publicKey, text => text.replace("sudo 1", "sudo 2"));
		await refused();
		fs.rmSync(settingsFile);
		await refused();
		install(publicKey);

		stream.close();
		await waitFor(() => stream.ended);
		// An app that doesn't ask for sudo (an older one, or without Plus) doesn't count as reachable.
		const plain = await openStream(phone, base, "?approvals=1");
		await Bun.sleep(50);
		await refused();
		expect(plain.events.some(event => event.type === "request")).toBe(false);

		// Nor does a push registration without it. With it, a closed app is paged.
		const push = (change: object) => phone.call(base, "POST", "/v1/push-token", JSON.stringify({ token: TARGET.token, environment: "production", topic: TARGET.topic, relay: RELAY, ...change }));
		await push({});
		await refused();
		await push({ sudo: true });
		const sudo = askAs(1002);
		await sudo.asking();
		sudo.hangUp();
		expect((await register()).body).toEqual({ registered: true, on: true });
	});

	test("the moment it's turned off, in any window", async () => {
		const { stream, follower } = await setup();
		const other = await HostState.open(state.home);
		other.updateConfig({ sudo: false });
		await refused();
		const off = await stream.next("sudo");
		expect(off).toEqual({ type: "sudo", sudo: { registered: true, on: false } });
		// Then nobody listens at all, so sudo isn't held up even briefly.
		await waitFor(() => !fs.existsSync(sudoSocketPath(state.home)), 5000);
		other.updateConfig({ sudo: true });
		await waitFor(() => fs.existsSync(sudoSocketPath(state.home)), 5000);
		expect(follower.bridge.status().role).toBe("follower");
	}, 15_000);

	test("a window that never said which process it is isn't asked", async () => {
		const { follower, leader } = await setup();
		for (const { owner } of (leader.bridge.leading as unknown as { sessions: Map<string, { owner?: { pid?: number } }> }).sessions.values()) if (owner?.pid === FOLLOWER) owner.pid = undefined;
		await refused(2002);
		expect(follower.results).toEqual([]);
	});
});

describe("what devices hear", () => {
	test("only an app that asked for sudo sees it, and only a supported Mac offers it", async () => {
		const { base, phone, stream } = await setup();
		const older = await openStream(phone, base, "?approvals=1");
		const sudo = askAs(1002);
		await sudoRequest(stream.events);
		const list = async (query: string) => (await phone.call(base, "GET", `/v1/requests${query}`)).body;
		expect((await list("?sudo=1")).requests).toHaveLength(1);
		expect((await list("?approvals=1")).requests).toHaveLength(0);
		expect((await list("")).host.capabilities).toEqual(["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact", "sudo"]);
		sudo.hangUp();
		await stream.next("closed");
		expect(older.events.some(event => event.type === "request" || event.type === "closed" || event.type === "sudo")).toBe(false);
		const snapshot = (events: HostEvent[]) => events.find(event => event.type === "snapshot") as Extract<HostEvent, { type: "snapshot" }>;
		expect(snapshot(stream.events).sudo).toEqual({ registered: true, on: true });
		expect(snapshot(older.events).sudo).toBeUndefined();
	});

	test("a computer that can't do it has no capability, route, status or socket", async () => {
		const leader = await agentWindow("leader", LEADER, { sudo: { supported: false } });
		const base = leader.bridge.urls()[0]!;
		const { register, phone } = await phoneWithKey(base);
		expect(await register()).toMatchObject({ status: 404, body: { error: "not_found" } });
		const stream = await openStream(phone, base);
		const snapshot = stream.events[0] as Extract<HostEvent, { type: "snapshot" }>;
		expect(snapshot.sudo).toBeUndefined();
		expect(snapshot.host.capabilities).toEqual(["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact"]);
		expect(fs.existsSync(sudoSocketPath(state.home))).toBe(false);
	});

	test("a sudo key needs proof, and pairing again drops it", async () => {
		const leader = await agentWindow("leader", LEADER);
		const base = leader.bridge.urls()[0]!;
		const { phone, register } = await phoneWithKey(base);
		const stream = await openStream(phone, base);
		const other = await generateKeyPair();
		expect((await register({ publicKey: other.publicKey })).body).toEqual({ error: "bad_proof" });
		expect((await register({ proof: 1 })).status).toBe(400);
		expect(state.device(phone.deviceId)!.sudo).toBeUndefined();
		expect((await register()).body).toEqual({ registered: true, on: false });
		expect(await stream.next("sudo")).toEqual({ type: "sudo", sudo: { registered: true, on: false } });
		await phone.pair(base, state.config.hostId, state.createPairingCode().code);
		expect(state.device(phone.deviceId)!.sudo).toBeUndefined();
	});

	for (const own of [true, false]) {
		test(`the banner says nothing about the command (${own ? "this computer's key" : "the relay"})`, async () => {
			if (own) state.saveApns(CREDENTIALS);
			const pushes = fakeSender();
			const leader = await agentWindow("leader", LEADER, { pushSender: pushes.factory });
			const base = leader.bridge.urls()[0]!;
			const { phone, register, publicKey } = await phoneWithKey(base);
			await register();
			install(publicKey);
			state.setPush(phone.deviceId, { ...TARGET, relay: RELAY, sudo: true });
			const plain = await phoneWithKey(base, "Older iPhone");
			state.setPush(plain.phone.deviceId, { ...TARGET, token: "b".repeat(64), relay: RELAY });
			const sudo = askAs(1002);
			await sudo.asking();
			await waitFor(() => pushes.sent.length > 0);
			expect(pushes.sent).toHaveLength(1);
			expect(pushes.sent[0]!.target.token).toBe(TARGET.token);
			expect(pushes.sent[0]!.message.payload.aps).toMatchObject({ badge: 1, alert: { title: "🔐 leader-project needs an admin OK" } });
			const { relayRequest } = await import("../../core/push");
			expect(JSON.stringify(pushes.sent[0]!.message)).not.toMatch(/secret-thing|rm |tester|\/tmp/);
			const relayed = relayRequest(pushes.sent[0]!.message);
			expect(relayed.kind).toBe("question");
			expect(JSON.stringify(relayed)).not.toMatch(/sudo|admin|project|Test Mac|secret|tester/);
			sudo.hangUp();
		});
	}
});

describe("the real module", () => {
	test("sudo in an agent's shell is approved by the phone's signature", async () => {
		const HERE = path.resolve(import.meta.dir, "../sudo");
		const mac = process.platform === "darwin";
		const program = path.join(state.home, "sudo");
		const uid = process.getuid!() || UID;
		const built = spawnSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-Ifake-pam", `-DPP_SETTINGS_FILE="${settingsFile}"`, `-DPP_SUDO="${program}"`, "harness.c", "../../sudo/message.c", ...(mac ? ["../../sudo/verify_apple.c", "-framework", "Security", "-framework", "CoreFoundation"] : ["-Wno-deprecated-declarations", "verify_openssl.c", "-lcrypto"]), "-o", program], { cwd: HERE, encoding: "utf8" });
		expect(built.stderr).toBe("");

		// This process plays the agent window, found with the real `ps`.
		const { processParents } = await import("../../core/sudo");
		const leader = await agentWindow("leader", process.pid, { sudo: { uid, parents: processParents } });
		const base = leader.bridge.urls()[0]!;
		const { phone, register, publicKey, sign } = await phoneWithKey(base);
		await register();
		install(publicKey, text => text, uid);
		fs.chmodSync(settingsFile, 0o644);
		const stream = await openStream(phone, base);

		const step = () => {
			const shell = spawn("/bin/sh", ["-c", `"${program}" id 'a b'; true`], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			shell.stdout.on("data", data => (out += data));
			shell.stderr.on("data", data => (out += data));
			return new Promise<string>(resolve => shell.on("close", () => resolve(out.trim())));
		};
		const approved = step();
		const request = await sudoRequest(stream.events);
		const message = Buffer.from(request.sudo.message, "base64");
		expect(decodeSudoMessage(message).args.map(String)).toEqual([program, "id", "a b"]);
		await phone.answer(base, request.requestId, 1, { choice: "approve", signature: await sign(message) });
		expect(await approved).toBe("yes ignore ignore yes");

		const after = stream.events.length;
		const denied = step();
		await phone.answer(base, (await sudoRequest(stream.events, after)).requestId, 1, { choice: "deny" });
		expect(await denied).toBe("ignore ignore ignore ignore");
	}, 60_000);
});

test("the log keeps how each sudo ended, and never the command", async () => {
	const { startRuntime } = await import("../../core/runtime");
	const before = process.env.PIED_PAGER_HOME;
	process.env.PIED_PAGER_HOME = state.home;
	const runtime = startRuntime({ harness: "omp" });
	try {
		const { bridge } = await runtime.ready;
		const { onResult } = (bridge as unknown as { desk: { onResult(result: SudoResult): void } }).desk;
		onResult({ outcome: "expired", sessionId: "s", project: "p" });
		expect(readAudit(state.home, 5)).toEqual([{ at: expect.any(String), kind: "sudo", deviceId: "", device: "", sessionId: "s", project: "p", outcome: "expired" }]);
	} finally {
		runtime.shutdown();
		if (before === undefined) delete process.env.PIED_PAGER_HOME;
		else process.env.PIED_PAGER_HOME = before;
	}
});
