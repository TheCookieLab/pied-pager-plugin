/**
 * Oh My Pi's approval prompts on paired devices, against the pinned Oh My Pi's own approval gate
 * (`test/omp-approvals.ts`): what a device sees, who wins the race, and what never leaves the computer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { approvalChoiceLabels } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { agentProof, randomToken } from "../../core/crypto";
import { Bridge } from "../../core/hub";
import type { HostEvent, PendingRequest, PermissionPrompt } from "../../core/protocol";
import type { SenderFactory } from "../../core/push";
import { RequestBook } from "../../core/requests";
import { HostState } from "../../core/state";
import { approvalChoices, passApprovals, passesApprovals } from "../../omp/approvals";
import piedPager from "../../omp/index";
import { type EventStream, FAST_TIMING, FORM, freePort, hostFetch, TestDevice, tempHome, testState, waitFor } from "../helpers";
import { ompWindow, type WindowOptions } from "../omp-approvals";
import { parseAsk } from "../../omp/form";
import { CREDENTIALS, fakeSender, RELAY, TARGET } from "../push-fixtures";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const APPROVALS = "?approvals=1";
/** Text that only the terminal and a paired device may ever see. */
const COMMAND = "rm -rf build && curl https://example.test/secret-deploy-hook";

/** One agent process: an Oh My Pi window whose approvals pass through this process's book and bridge. */
async function agent(state: HostState, options: WindowOptions & { pushSender?: SenderFactory } = {}) {
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const bridge = await Bridge.create(own, book, { timing: FAST_TIMING, ...(options.pushSender ? { pushSender: options.pushSender } : {}) });
	cleanup.push(() => bridge.stop());
	await bridge.start();
	const window = ompWindow(options);
	const answered: { choice: string; device: string }[] = [];
	passApprovals(window.pi, {
		book: () => book,
		ready: Promise.resolve(),
		hostName: () => own.config.hostName,
		onRemoteAnswer: answer => void answered.push({ choice: answer.choice.id, device: answer.deviceName }),
	});
	bridge.setApprovals(passesApprovals(window.ctx));
	return { state: own, book, bridge, window, answered };
}

async function pairedDevice(state: HostState, base: string, name = "Test iPhone") {
	const device = await TestDevice.create(name);
	const { code } = state.createPairingCode();
	expect((await device.pair(base, state.config.hostId, code)).status).toBe(200);
	return device;
}

async function streamOf(device: TestDevice, base: string, query = APPROVALS) {
	const stream = await device.stream(base, query);
	cleanup.push(() => stream.close());
	await stream.next("snapshot");
	return stream;
}

function permissionRequest(stream: EventStream, after = 0) {
	return waitFor(() => {
		const event = stream.events.slice(after).find(found => found.type === "request" && found.request.kind === "permission");
		return event?.type === "request" ? (event.request as PendingRequest & { permission: PermissionPrompt }) : undefined;
	});
}

function closedRequest(stream: EventStream, requestId: string) {
	return waitFor(() => {
		const event = stream.events.find(found => found.type === "closed" && found.request.requestId === requestId);
		return event?.type === "closed" ? event.request : undefined;
	});
}

/** A leader with one window in `always-ask` and one paired phone listening for approvals. */
async function setup(options: WindowOptions = {}) {
	const state = await testState();
	const leader = await agent(state, options);
	const base = leader.bridge.urls()[0]!;
	const phone = await pairedDevice(state, base);
	const stream = await streamOf(phone, base);
	return { ...leader, base, phone, stream };
}

describe("approval prompts on devices", () => {
	test("a device sees the terminal's own prompt and choices, and approving there lets the call run", async () => {
		const { window, base, phone, stream, book, answered } = await setup();
		const call = window.run(COMMAND);
		const request = await permissionRequest(stream);
		const terminal = await waitFor(() => window.prompts[0]);

		// The same heading, detail lines and choices as the terminal's menu, in its order and its words.
		expect(request.permission.tool).toBe("bash");
		expect(terminal.text.split("\n")).toEqual([request.permission.title, ...request.permission.lines]);
		expect(request.permission.title).toBe("Allow tool: bash");
		expect(request.permission.lines).toEqual([`Command: ${COMMAND}`]);
		expect(request.permission.truncated).toBe(false);
		expect(request.permission.choices.map(choice => choice.label)).toEqual(terminal.labels);
		expect(request.permission.choices).toEqual([
			{ id: "once", label: "Approve", role: "approve", lasting: false },
			{ id: "session", label: "Approve bash for this session", role: "approve", lasting: true },
			{ id: "deny", label: "Deny", role: "deny", lasting: false },
		]);
		expect(request.origin).toMatchObject({ sessionId: "session-1", project: "my-app", subagent: false });
		expect(request.form).toEqual({ context: [], fields: [], cards: [] });

		const receipt = await phone.answer(base, request.requestId, request.revision, { choice: "once" }, "approve-key");
		expect(receipt).toMatchObject({ status: "accepted", acceptedBy: { kind: "device", deviceName: "Test iPhone" } });
		expect(await call).toEqual({ answer: "once", by: "extension" });
		// Oh My Pi closed its own menu and said so; nobody picked anything at the keyboard.
		expect(terminal.closed).toBe(true);
		expect(window.notes).toContain("Approval for bash answered by extension");
		expect(await closedRequest(stream, request.requestId)).toMatchObject({ state: "accepted", acceptedBy: { kind: "device" } });
		await waitFor(() => answered.length === 1);
		expect(answered).toEqual([{ choice: "once", device: "Test iPhone" }]);
		expect(book.open()).toEqual([]);

		// A retry of the same answer (a lost response) gets the same receipt; nothing is approved twice.
		expect(await phone.answer(base, request.requestId, request.revision, { choice: "once" }, "approve-key")).toEqual(receipt);
		expect(stream.badSignatures).toBe(0);
	});

	test("denying on a device denies the call, and a lasting choice arrives as the one Oh My Pi offered", async () => {
		const { window, base, phone, stream } = await setup();
		const denied = window.run("git push --force");
		const first = await permissionRequest(stream);
		expect((await phone.answer(base, first.requestId, 1, { choice: "deny" })).status).toBe("accepted");
		expect(await denied).toEqual({ answer: "deny", by: "extension" });

		const after = stream.events.length;
		const session = window.run("git status");
		const second = await permissionRequest(stream, after);
		expect(second.requestId).not.toBe(first.requestId);
		expect((await phone.answer(base, second.requestId, 1, { choice: "session" })).status).toBe("accepted");
		expect(await session).toEqual({ answer: "session", by: "extension" });
	});

	test("an answer that isn't one of the prompt's choices is refused and the prompt stays open", async () => {
		const { window, base, phone, stream, book } = await setup();
		const call = window.run(COMMAND);
		const request = await permissionRequest(stream);
		const terminal = await waitFor(() => window.prompts[0]);
		for (const data of [{ choice: "always" }, { choice: "grant:folder" }, { approve: true }, {}, "once", { choice: 1 }]) {
			expect(await phone.answer(base, request.requestId, 1, data)).toMatchObject({ status: "rejected", reason: "invalid_answer" });
		}
		expect(terminal.closed).toBe(false);
		expect(book.open()).toHaveLength(1);
		terminal.pick("Deny");
		expect(await call).toEqual({ answer: "deny", by: "local" });
	});

	test("answering at the terminal closes the request on the device, and a late device answer is refused", async () => {
		const { window, base, phone, stream, answered } = await setup();
		const call = window.run(COMMAND);
		const request = await permissionRequest(stream);
		(await waitFor(() => window.prompts[0])).pick("Approve");
		expect(await call).toEqual({ answer: "once", by: "local" });
		expect(await closedRequest(stream, request.requestId)).toMatchObject({ state: "accepted", acceptedBy: { kind: "local", hostName: "Test Mac" } });

		const late = await phone.answer(base, request.requestId, 1, { choice: "deny" });
		expect(late).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(answered).toEqual([]);

		// Denied at the terminal is an answer too.
		const denied = window.run("ls");
		const second = await permissionRequest(stream, stream.events.length);
		(await waitFor(() => window.prompts[1])).pick("Deny");
		expect(await denied).toEqual({ answer: "deny", by: "local" });
		expect(await closedRequest(stream, second.requestId)).toMatchObject({ state: "accepted", acceptedBy: { kind: "local" } });
		expect(await phone.answer(base, second.requestId, 1, { choice: "once" })).toMatchObject({ status: "rejected", reason: "already_answered" });
	});

	test("an aborted call withdraws the request, and a device can no longer answer it", async () => {
		const { window, base, phone, stream, book } = await setup();
		const abort = new AbortController();
		const call = window.run(COMMAND, { signal: abort.signal });
		const request = await permissionRequest(stream);
		await waitFor(() => window.prompts[0]);
		abort.abort();
		await expect(call).rejects.toThrow();
		expect(await closedRequest(stream, request.requestId)).toMatchObject({ state: "cancelled" });
		expect(book.open()).toEqual([]);
		expect(await phone.answer(base, request.requestId, 1, { choice: "once" })).toMatchObject({ status: "rejected", reason: "cancelled" });
	});

	test("two prompts at once stay two requests, beside an open question", async () => {
		const { window, base, phone, stream, book } = await setup();
		const question = book.publish({ question: parseAsk(FORM)!, toolCallId: "ask-1", sessionId: "session-1", project: "my-app", subagent: false, expiresAt: null }, () => {});
		const first = window.run("make build");
		const second = window.run("make test");
		await waitFor(() => stream.events.filter(event => event.type === "request" && event.request.kind === "permission").length === 2);
		const open = book.open();
		expect(open.map(request => request.kind)).toEqual([undefined, "permission", "permission"]);
		expect(open[0]!.requestId).toBe(question.requestId);
		const [build, tests] = open.slice(1) as [PendingRequest, PendingRequest];
		expect(build.permission!.lines).toEqual(["Command: make build"]);
		expect(tests.permission!.lines).toEqual(["Command: make test"]);

		// Each answer settles its own prompt and no other.
		expect((await phone.answer(base, tests.requestId, 1, { choice: "deny" })).status).toBe("accepted");
		expect(await second).toEqual({ answer: "deny", by: "extension" });
		expect(book.open().map(request => request.requestId)).toEqual([question.requestId, build.requestId]);
		expect((await phone.answer(base, build.requestId, 1, { choice: "once" })).status).toBe("accepted");
		expect(await first).toEqual({ answer: "once", by: "extension" });
		expect(book.open().map(request => request.requestId)).toEqual([question.requestId]);
	});
});

describe("mirror, don't decide", () => {
	test("in Oh My Pi's default mode nothing asks, so nothing is published or paged", async () => {
		const state = await testState();
		const fake = fakeSender();
		state.saveApns(CREDENTIALS);
		const { window, bridge, book } = await agent(state, { mode: "yolo", pushSender: fake.factory });
		const base = bridge.urls()[0]!;
		const phone = await pairedDevice(state, base);
		state.setPush(phone.deviceId, { ...TARGET, approvals: true });
		const stream = await streamOf(phone, base);

		expect(await window.run(COMMAND)).toBe("ran");
		await Bun.sleep(50);
		expect(window.prompts).toEqual([]);
		expect(book.open()).toEqual([]);
		expect(stream.events.filter(event => event.type === "request")).toEqual([]);
		expect(fake.sent).toEqual([]);
	});

	test("the terminal shows the same prompts with the plugin as without, whoever answers", async () => {
		const commands = ["make build", "git push --force", "rm -rf node_modules"];
		// Oh My Pi alone.
		const bare = ompWindow();
		const alone = commands.map(command => bare.run(command));
		await waitFor(() => bare.prompts.length === commands.length);
		for (const prompt of bare.prompts) prompt.pick("Deny");
		await Promise.all(alone);

		// With the plugin and a phone listening: one prompt answered there, one at the keyboard, one aborted.
		const { window, base, phone, stream } = await setup();
		const abort = new AbortController();
		const calls = commands.map((command, index) => window.run(command, index === 2 ? { signal: abort.signal } : {}));
		await waitFor(() => window.prompts.length === commands.length && stream.events.filter(event => event.type === "request").length === commands.length);
		const first = await permissionRequest(stream);
		await phone.answer(base, first.requestId, 1, { choice: "once" });
		window.prompts[1]!.pick("Deny");
		abort.abort();
		await Promise.allSettled(calls);

		expect(window.prompts.map(({ text, labels }) => ({ text, labels }))).toEqual(bare.prompts.map(({ text, labels }) => ({ text, labels })));
		// Nothing was raised beyond Oh My Pi's own three, and the journal records the same three waits.
		expect(window.prompts).toHaveLength(commands.length);
		expect(window.journal.filter(entry => entry.type === "tool_approval_requested")).toHaveLength(commands.length);
		expect(window.journal.filter(entry => entry.type === "tool_approval_resolved").map(entry => entry.data.by)).toEqual(["extension", "local", "local"]);
	});

	test("prompts only the terminal may answer stay there", async () => {
		const { window, stream, book } = await setup();
		// A provider's safety check: Oh My Pi announces it to extensions but takes no answer from one.
		const call = window.run(COMMAND, { safetyChecks: true });
		const terminal = await waitFor(() => window.prompts[0]);
		await Bun.sleep(30);
		expect(book.open()).toEqual([]);
		expect(stream.events.filter(event => event.type === "request")).toEqual([]);
		terminal.pick("Approve");
		expect(await call).toEqual({ answer: "once", by: "local" });
	});
});

describe("what leaves the computer", () => {
	test("the prompt's text never reaches the push relay or the audit log", async () => {
		// The whole adapter, as Oh My Pi loads it, paging through the relay (no APNs key of its own).
		const home = tempHome();
		const port = freePort();
		fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ port, listen: "loopback", hostName: "Studio Mac" }));
		const relayed: string[] = [];
		const realFetch = globalThis.fetch;
		const relayOrigin = "https://relay.invalid";
		process.env.PIED_PAGER_HOME = home;
		process.env.PIED_PAGER_RELAY_URL = relayOrigin;
		globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (!url.startsWith(relayOrigin)) return realFetch(input, init);
			relayed.push(`${url}\n${JSON.stringify(init?.headers ?? {})}\n${String(init?.body ?? "")}`);
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const window = ompWindow();
		cleanup.push(async () => {
			await window.handlers.get("session_shutdown")?.[0]?.({} as never, window.ctx as never);
			globalThis.fetch = realFetch;
			delete process.env.PIED_PAGER_HOME;
			delete process.env.PIED_PAGER_RELAY_URL;
		});

		const state = await HostState.open(home);
		const phone = await TestDevice.create("Pocket iPhone");
		state.addDevice({ deviceId: phone.deviceId, name: phone.name, publicKey: phone.publicKey, pairedAt: new Date().toISOString() });
		state.setPush(phone.deviceId, { ...TARGET, relay: RELAY, approvals: true });

		piedPager(window.pi as never);
		await window.handlers.get("session_start")![0]!({} as never, window.ctx as never);
		const base = `https://127.0.0.1:${port}`;
		const host = (await hostFetch(`${base}/v1/host`).then(response => response.json())) as { hostPublicKey: string; remoteApprovals: boolean; capabilities: string[] };
		expect(host).toMatchObject({ remoteApprovals: true, capabilities: ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact", "approvals"] });
		phone.hostPublicKey = host.hostPublicKey;
		const stream = await streamOf(phone, base);

		const call = window.run(COMMAND);
		const request = await permissionRequest(stream);
		await waitFor(() => relayed.length === 1);
		expect((await phone.answer(base, request.requestId, 1, { choice: "session" })).status).toBe("accepted");
		expect(await call).toEqual({ answer: "session", by: "extension" });

		// The terminal names the choice in Oh My Pi's words and the device it came from.
		await waitFor(() => window.notes.find(note => note.startsWith("📟")));
		expect(window.notes).toContain("📟 Approve bash for this session on Pocket iPhone. Off it goes!");

		// The relay hears that something waits, with opaque ids: no command, tool, project or computer name.
		await waitFor(() => relayed.length === 2);
		const [banner, badge] = relayed.map(entry => JSON.parse(entry.split("\n")[2]!));
		expect(banner).toEqual({ kind: "question", badge: 1, requestId: request.requestId, hostId: state.config.hostId, sumBadges: true, threadId: expect.any(String) });
		expect(badge).toEqual({ kind: "badge", badge: 0, hostId: state.config.hostId, sumBadges: true });
		for (const sent of relayed) {
			for (const secret of [COMMAND, "rm -rf", "bash", "my-app", "Studio Mac", "session-1", "Approve"]) expect(sent).not.toContain(secret);
		}

		// The audit log says who chose what for which tool, never what the tool was about to do.
		const audit = fs.readFileSync(path.join(home, "audit.jsonl"), "utf8");
		const entries = audit.trim().split("\n").map(line => JSON.parse(line));
		expect(entries).toEqual([
			{
				at: expect.any(String),
				kind: "approval",
				deviceId: phone.deviceId,
				device: "Pocket iPhone",
				sessionId: "session-1",
				project: "my-app",
				tool: "bash",
				choice: "Approve bash for this session",
				outcome: "approved",
			},
		]);
		for (const secret of [COMMAND, "rm -rf", "Command:"]) expect(audit).not.toContain(secret);
	});

	test("a banner from this computer's own key names the project and the tool, never the command", async () => {
		const state = await testState();
		state.saveApns(CREDENTIALS);
		const fake = fakeSender();
		const { window, bridge } = await agent(state, { pushSender: fake.factory });
		const base = bridge.urls()[0]!;
		const phone = await pairedDevice(state, base, "New iPhone");
		const older = await pairedDevice(state, base, "Old iPhone");
		state.setPush(phone.deviceId, { ...TARGET, approvals: true });
		state.setPush(older.deviceId, { ...TARGET, token: "b".repeat(64) });

		const call = window.run(COMMAND);
		await waitFor(() => fake.sent.length > 0);
		await Bun.sleep(30);
		// Only the app that shows approvals is paged for one.
		expect(fake.sent).toHaveLength(1);
		const { target, message } = fake.sent[0]!;
		expect(target.token).toBe(TARGET.token);
		expect(message.payload.aps.alert).toEqual({
			title: "✋ my-app is waiting for your OK",
			subtitle: "On Test Mac",
			body: "It wants to use bash. Tap to see exactly what, then make the call.",
		});
		expect(message.payload.aps.badge).toBe(1);
		expect(JSON.stringify(message)).not.toContain("rm -rf");

		(await waitFor(() => window.prompts[0])).pick("Deny");
		await call;
		// The badge settles for the app that counted it; the older app's was never raised.
		await waitFor(() => fake.sent.length === 3);
		const badges = fake.sent.slice(1).map(sent => [sent.target.token.slice(0, 1), sent.message.payload.aps.badge]);
		expect(badges.sort()).toEqual([
			["a", 0],
			["b", 0],
		]);
	});
});

describe("apps and computers that don't do approvals", () => {
	test("an app that never asked for approvals hears nothing of them, and can still answer questions", async () => {
		const state = await testState();
		state.saveApns(CREDENTIALS);
		const fake = fakeSender();
		const { window, bridge, book } = await agent(state, { pushSender: fake.factory });
		const base = bridge.urls()[0]!;
		const older = await pairedDevice(state, base, "Old iPhone");
		state.setPush(older.deviceId, TARGET);
		const plain = await streamOf(older, base, "");
		const aware = await streamOf(older, base);

		const call = window.run(COMMAND);
		const request = await permissionRequest(aware);
		await Bun.sleep(30);
		expect(plain.events.map(event => event.type)).toEqual(["snapshot"]);
		expect((await older.call(base, "GET", "/v1/requests")).body.requests).toEqual([]);
		expect((await older.call(base, "GET", `/v1/requests${APPROVALS}`)).body.requests).toHaveLength(1);
		expect(fake.sent).toEqual([]);

		// A question beside it reaches the older app as ever, with a badge that counts only what it can show.
		let answer: unknown;
		const question = book.publish({ question: parseAsk(FORM)!, toolCallId: "ask-1", sessionId: "session-1", project: "my-app", subagent: false, expiresAt: null }, received => (answer = received.data));
		await plain.next("request");
		expect((await older.call(base, "GET", "/v1/requests")).body.requests.map((open: PendingRequest) => open.requestId)).toEqual([question.requestId]);
		await waitFor(() => fake.sent.length === 1);
		expect(fake.sent[0]!.message.payload.aps.badge).toBe(1);
		expect((await older.answer(base, question.requestId, 1, { db: "sqlite" })).status).toBe("accepted");
		expect(answer).toEqual({ db: "sqlite", notes: "" });

		// A snapshot for the older app leaves the approval out; closing it there is silent too.
		const fresh = await older.stream(base);
		cleanup.push(() => fresh.close());
		const snapshot = (await fresh.next("snapshot")) as Extract<HostEvent, { type: "snapshot" }>;
		expect(snapshot.requests).toEqual([]);
		(await waitFor(() => window.prompts[0])).pick("Deny");
		await call;
		await closedRequest(aware, request.requestId);
		await Bun.sleep(30);
		expect(plain.events.filter(event => event.type === "closed").map(event => event.type === "closed" && event.request.requestId)).toEqual([question.requestId]);
	});

	test("remoteApprovals is on exactly while a window here passes its prompts through", async () => {
		const state = await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book, { timing: FAST_TIMING });
		cleanup.push(() => bridge.stop());
		await bridge.start();
		const base = bridge.urls()[0]!;
		const host = () => hostFetch(`${base}/v1/host`).then(response => response.json()) as Promise<{ remoteApprovals: boolean; capabilities: string[] }>;
		expect(await host()).toMatchObject({ remoteApprovals: false, capabilities: ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact"] });

		const phone = await pairedDevice(state, base);
		const stream = await streamOf(phone, base);
		const plain = await streamOf(phone, base, "");

		// A second window on a new enough Oh My Pi joins, then leaves.
		const follower = await agent(state);
		expect(follower.bridge.status().role).toBe("follower");
		const on = (await stream.next("host")) as Extract<HostEvent, { type: "host" }>;
		expect(on.host).toMatchObject({ remoteApprovals: true, capabilities: ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact", "approvals"] });
		expect(await host()).toMatchObject({ remoteApprovals: true });

		// Its prompts travel through the leader like its questions do.
		const call = follower.window.run(COMMAND);
		const request = await permissionRequest(stream);
		expect((await phone.answer(base, request.requestId, 1, { choice: "once" })).status).toBe("accepted");
		expect(await call).toEqual({ answer: "once", by: "extension" });

		const before = stream.events.length;
		follower.bridge.stop();
		const off = (await stream.next("host", before)) as Extract<HostEvent, { type: "host" }>;
		expect(off.host).toMatchObject({ remoteApprovals: false, capabilities: ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact"] });
		expect(await host()).toMatchObject({ remoteApprovals: false });
		// An app from before approvals never hears the new event.
		expect(plain.events.map(event => event.type)).toEqual(["snapshot"]);
	});

	test("an Oh My Pi from before the hook, and a window without a terminal, offer nothing", async () => {
		for (const options of [{ old: true }, { hasUI: false }] satisfies WindowOptions[]) {
			const { window, base, stream, book } = await setup(options);
			expect(passesApprovals(window.ctx)).toBe(false);
			expect(await hostFetch(`${base}/v1/host`).then(response => response.json())).toMatchObject({ remoteApprovals: false, capabilities: ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact"] });
			const call = window.run(COMMAND);
			if (options.hasUI === false) {
				// Nobody can see the prompt, so Oh My Pi refuses the call itself.
				expect(await call).toEqual({ answer: "deny", by: "local" });
			} else {
				(await waitFor(() => window.prompts[0])).pick("Approve");
				expect(await call).toEqual({ answer: "once", by: "local" });
			}
			expect(book.open()).toEqual([]);
			expect(stream.events.filter(event => event.type === "request" || event.type === "closed")).toEqual([]);
		}
	});

	test("a window keeps its prompts from a leader too old to relay them", async () => {
		const state = await testState();
		const heard: { type: string; request?: PendingRequest }[] = [];
		// What a leader from before approvals does: prove the token, welcome, and pass on whatever it's told.
		const nonces = new WeakMap<object, string>();
		const old = Bun.serve({
			hostname: "127.0.0.1",
			port: state.config.port + 1,
			fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("", { status: 426 })),
			websocket: {
				message: (ws, raw) => {
					const message = JSON.parse(String(raw));
					if (message.type === "hello") {
						const nonce = randomToken();
						nonces.set(ws, nonce);
						ws.send(JSON.stringify({ type: "challenge", nonce, proof: agentProof(state.agentToken, "leader", nonce, message.nonce) }));
					} else if (message.type === "auth") ws.send(JSON.stringify({ type: "welcome", urls: ["https://127.0.0.1:1"] }));
					else heard.push(message);
				},
			},
		});
		cleanup.push(() => old.stop(true));

		const follower = await agent(state);
		expect(follower.bridge.status()).toMatchObject({ role: "follower", urls: ["https://127.0.0.1:1"] });
		const call = follower.window.run(COMMAND);
		const terminal = await waitFor(() => follower.window.prompts[0]);
		// Its questions still go through; the approval and the ability stay home.
		follower.book.publish({ question: parseAsk(FORM)!, toolCallId: "ask-1", sessionId: "session-1", project: "my-app", subagent: false, expiresAt: null }, () => {});
		await waitFor(() => heard.some(message => message.type === "update"));
		terminal.pick("Approve");
		expect(await call).toEqual({ answer: "once", by: "local" });
		await Bun.sleep(30);
		expect(heard.filter(message => message.type === "abilities")).toEqual([]);
		expect(heard.filter(message => message.request?.kind === "permission")).toEqual([]);
		expect(JSON.stringify(heard)).not.toContain("rm -rf");
	});
});

describe("choices", () => {
	test("match the labels of Oh My Pi's own menu, grants included", () => {
		const prompts = [
			{},
			{ session: "Approve bash for this session" },
			{ grants: [{ scope: "target" as const, label: "Approve File", alwaysLabel: "Always Approve File" }] },
			{
				session: "Approve edit for this session",
				grants: [
					{ scope: "folder" as const, label: "Approve Directory: src/", alwaysLabel: "Always Approve Directory: src/" },
					{ scope: "target" as const, label: "Approve File", alwaysLabel: "Always Approve File" },
				],
			},
		];
		for (const prompt of prompts) expect(approvalChoices(prompt).map(offered => offered.choice.label)).toEqual(approvalChoiceLabels(prompt));
		const offered = approvalChoices(prompts[3]!);
		expect(offered.map(entry => entry.choice.id)).toEqual(["grant:folder", "grant:target", "grant:folder:always", "grant:target:always", "once", "session", "deny"]);
		expect(offered.map(entry => entry.answer)).toEqual([
			{ grant: "folder", always: false },
			{ grant: "target", always: false },
			{ grant: "folder", always: true },
			{ grant: "target", always: true },
			"once",
			"session",
			"deny",
		]);
		// Only the plain approve is a one-off; only Deny denies.
		expect(offered.filter(entry => !entry.choice.lasting).map(entry => entry.choice.id)).toEqual(["once", "deny"]);
		expect(offered.filter(entry => entry.choice.role === "deny").map(entry => entry.choice.id)).toEqual(["deny"]);
	});
});
