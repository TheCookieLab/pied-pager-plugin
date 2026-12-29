import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { generateKeyPair, sha256Hex, Signer, uuidv7 } from "../../core/crypto";
import { Bridge } from "../../core/hub";
import { execFileSync } from "node:child_process";
import { findOnPath, LAUNCH_ENV, Launches, LaunchStore, takeLaunch, type TerminalHost, TmuxHost } from "../../core/launch";
import { projectId, ProjectStore } from "../../core/projects";
import { PromptGate, readAudit } from "../../core/prompts";
import {
	type AgentKind,
	endSigningString,
	type LaunchSubmission,
	launchSigningString,
	type PromptDelivery,
	promptKeySigningString,
	type WireSession,
} from "../../core/protocol";
import { RequestBook } from "../../core/requests";
import { type PromptPort, SessionStore, SessionTracker } from "../../core/sessions";
import { HostState } from "../../core/state";
import type { TranscriptEntry } from "../../core/transcript";
import type { Timing } from "../../core/timing";
import { FAST_TIMING, TestDevice, tempHome, testState, waitFor } from "../helpers";

const ROOT = path.resolve(import.meta.dir, "../..");
const TMUX = findOnPath("tmux");

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

/** One agent window: a session, an agent that records what it was handed, and its own Pied Pager. */
async function agentWindow(state: HostState, sessionId: string, options: { cwd?: string; launcher?: TerminalHost; agent?: AgentKind; timing?: Timing; refuses?: boolean } = {}) {
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const tracker = new SessionTracker({ store: new SessionStore(own.home), auditHome: own.home, summaryDelayMs: 5, projects: new ProjectStore(own.home) });
	const bridge = await Bridge.create(own, book, { timing: options.timing ?? FAST_TIMING, sessions: tracker, ...(options.launcher ? { launcher: options.launcher } : {}) });
	const entries: TranscriptEntry[] = [];
	const sent: { text: string; deliverAs: PromptDelivery }[] = [];
	const notes: string[] = [];
	const port: PromptPort = {
		send: async (text, deliverAs) => {
			if (options.refuses) throw new Error("busy");
			sent.push({ text, deliverAs });
			// A real agent starts its run as soon as it takes a prompt.
			begin(text);
		},
		isIdle: () => true,
		abort: () => {},
		notify: text => {
			notes.push(text);
		},
	};
	const close = () => {
		tracker.dispose();
		bridge.stop();
	};
	cleanup.push(close);
	await bridge.start();
	tracker.start({
		sessionId,
		agent: options.agent ?? "omp",
		project: options.cwd ? path.basename(options.cwd) : "proj",
		...(options.cwd ? { cwd: options.cwd } : {}),
		title: () => "Work",
		entries: () => entries,
		prompts: port,
	});
	let turn = 0;
	const begin = (prompt: string) => {
		turn++;
		entries.push({ type: "message", id: `${sessionId}-u${turn}`, timestamp: new Date().toISOString(), message: { role: "user", content: prompt } });
		tracker.runStart();
	};
	const finish = (reply: string) => {
		entries.push({ type: "message", id: `${sessionId}-a${turn}`, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: reply }] } });
		tracker.runEnd();
	};
	const run = (prompt: string, reply: string) => {
		begin(prompt);
		finish(reply);
	};
	return { state: own, book, bridge, tracker, sent, notes, run, finish, close };
}

/**
 * Stands in for tmux: "opening a window" starts another agent window in this process, with the launch id in
 * an environment of its own, the way a real agent process would get it.
 */
function fakeTerminal(state: HostState) {
	const windows = new Map<string, Awaited<ReturnType<typeof agentWindow>> | undefined>();
	const terminal = {
		installed: true,
		agents: ["omp"] as AgentKind[],
		/** Windows open but their agent never comes up. */
		silent: false,
		/** The agent picks up an earlier session, as `--continue` would, and won't take a prompt. */
		resumedAndRefusing: false,
		opened: [] as { name: string; cwd: string; command: readonly string[]; env: Readonly<Record<string, string>> }[],
		windows,
		host: undefined as unknown as TerminalHost,
	};
	terminal.host = {
		available: () => terminal.installed,
		command: agent => (terminal.agents.includes(agent) ? [`/fake/bin/${agent}`] : undefined),
		open: async window => {
			terminal.opened.push(window);
			windows.set(window.name, undefined);
			if (terminal.silent) return;
			const sessionId = `s-${window.name}`;
			const opened = await agentWindow(state, sessionId, { cwd: window.cwd, refuses: terminal.resumedAndRefusing });
			if (!windows.has(window.name)) return opened.close();
			windows.set(window.name, opened);
			if (terminal.resumedAndRefusing) opened.run("Earlier", "Done.");
			await takeLaunch({ state: opened.state, bridge: opened.bridge, sessions: opened.tracker }, sessionId, { ...window.env });
		},
		close: async name => {
			windows.get(name)?.close();
			windows.delete(name);
		},
		names: async () => [...windows.keys()],
		attach: name => `tmux -L pied-pager attach -t ${name}`,
	};
	return terminal;
}

/** A paired iPhone that holds a prompt key, with `/pager allow` done. */
async function allowedPhone(state: HostState, base: string, name = "Test iPhone") {
	const device = await TestDevice.create(name);
	const { code } = state.createPairingCode();
	expect((await device.pair(base, state.config.hostId, code)).status).toBe(200);
	const pair = await generateKeyPair();
	const key = await Signer.from(pair);
	await device.call(base, "POST", "/v1/prompt-key", JSON.stringify({ publicKey: pair.publicKey, proof: await key.sign(promptKeySigningString(state.config.hostId, device.deviceId, pair.publicKey)) }));
	state.allowPrompts(name, true);
	const submission = async (project: string, text: string, overrides: Partial<LaunchSubmission> = {}, signer = key): Promise<LaunchSubmission> => {
		const body = { projectId: project, agent: "omp" as AgentKind, idempotencyKey: uuidv7(), deviceId: device.deviceId, issuedAt: Date.now(), ...overrides };
		return { ...body, text, signature: await signer.sign(launchSigningString(body, sha256Hex(text))), ...("signature" in overrides ? { signature: overrides.signature! } : {}) };
	};
	const launch = async (project: string, text: string, overrides: Partial<LaunchSubmission> = {}, signer = key) =>
		device.call(base, "POST", "/v1/sessions", JSON.stringify(await submission(project, text, overrides, signer)));
	const end = async (sessionId: string, signer = key) => {
		const body = { sessionId, idempotencyKey: uuidv7(), deviceId: device.deviceId, issuedAt: Date.now() };
		return device.call(base, "POST", `/v1/sessions/${encodeURIComponent(sessionId)}/end`, JSON.stringify({ ...body, signature: await signer.sign(endSigningString(body)) }));
	};
	return { device, key, submission, launch, end };
}

/** A leader that gives a new window long enough that only what a test does settles a start. */
const PATIENT: Timing = { ...FAST_TIMING, launchWaitMs: 60_000 };

/** A leader that ran a turn in `folder`, a fake terminal, and an allowed iPhone. */
async function desk(overrides: Record<string, unknown> = {}, timing: Timing = FAST_TIMING) {
	const state = await testState({ prompts: true, ...overrides });
	const folder = path.join(tempHome(), "shop-api");
	fs.mkdirSync(folder);
	const terminal = fakeTerminal(state);
	const leader = await agentWindow(state, "s-desk", { cwd: folder, launcher: terminal.host, timing });
	leader.run("First", "Done.");
	const base = leader.bridge.urls()[0]!;
	const phone = await allowedPhone(state, base);
	const sessions = () => leader.bridge.leading!.listSessions();
	return { state, folder, terminal, leader, base, phone, sessions, project: projectId(folder) };
}

describe("sessions a device starts", () => {
	test("lists folders without their paths, starts a session there and hands it the prompt once", async () => {
		const { state, folder, terminal, leader, base, phone, sessions, project } = await desk();
		expect((await phone.device.call(base, "GET", "/v1/host")).body.capabilities).toContain("launch");

		const listed = await phone.device.call(base, "GET", "/v1/projects");
		expect(listed.signed).toBe(true);
		expect(listed.body.projects).toEqual([{ projectId: project, name: "shop-api", agents: ["omp"], lastAgent: "omp", lastUsedAt: expect.any(String) }]);
		expect(JSON.stringify(listed.body)).not.toContain(folder);

		const submission = await phone.submission(project, "Run the tests, then fix what fails");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(started.signed).toBe(true);
		expect(started.body).toEqual({ status: "starting", launchId: expect.any(String), idempotencyKey: submission.idempotencyKey, at: expect.any(String) });

		// The window opened in the folder, running the agent, and nothing on its command line or in its
		// environment is the prompt.
		expect(terminal.opened).toHaveLength(1);
		const opened = terminal.opened[0]!;
		expect(opened).toMatchObject({ cwd: folder, command: ["/fake/bin/omp"], env: { [LAUNCH_ENV]: started.body.launchId } });
		expect(opened.name).toMatch(/^pp-shop-api-[0-9a-f]{4}$/);
		expect(JSON.stringify(opened)).not.toContain("Run the tests");

		// Its session is listed like any other, and says who started it.
		const sessionId = `s-${opened.name}`;
		const session = await waitFor(() => sessions().find(candidate => candidate.sessionId === sessionId && candidate.launchId));
		expect(session).toMatchObject({ project: "shop-api", projectId: project, startedBy: { kind: "device", deviceName: "Test iPhone" }, launchId: started.body.launchId, canPrompt: true });
		expect(JSON.stringify(sessions())).not.toContain(folder);
		const window = terminal.windows.get(opened.name)!;
		expect(window.sent).toEqual([{ text: "Run the tests, then fix what fails", deliverAs: "followUp" }]);
		expect(window.notes[0]).toBe(`📟 Started from Test iPhone. At your desk: tmux -L pied-pager attach -t ${opened.name}`);
		expect(leader.sent).toEqual([]);

		// Its first turn came from the device.
		window.finish("All green.");
		const turns = await phone.device.call(base, "GET", `/v1/sessions/${sessionId}/turns`);
		expect(turns.body.turns[0]).toMatchObject({ prompt: "Run the tests, then fix what fails", from: { kind: "device", deviceName: "Test iPhone" } });

		// The same request again answers the same and starts nothing.
		const retry = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(retry.body).toEqual(started.body);
		expect(terminal.opened).toHaveLength(1);
		expect(window.sent).toHaveLength(1);

		// The log says a session was started, and then what it was told.
		const audit = readAudit(state.home, 5);
		expect(audit[0]).toMatchObject({ kind: "prompt", device: "Test iPhone", sessionId, project: "shop-api", outcome: "started", text: "Run the tests, then fix what fails" });
		expect(audit[1]).toMatchObject({ kind: "launch", device: "Test iPhone", project: "shop-api", agent: "omp", outcome: "starting", chars: 34 });
		expect(audit[1]!.text).toBeUndefined();
		// The record that says which window it is keeps no prompt.
		expect(fs.readFileSync(path.join(state.home, "launches.json"), "utf8")).not.toContain("Run the tests");
		expect(fs.statSync(path.join(state.home, "launches.json")).mode & 0o777).toBe(0o600);
	});

	test("two copies of one request arriving together start one session", async () => {
		const { terminal, base, phone, project } = await desk();
		const body = JSON.stringify(await phone.submission(project, "Tidy the README"));
		const [first, second] = await Promise.all([phone.device.call(base, "POST", "/v1/sessions", body), phone.device.call(base, "POST", "/v1/sessions", body)]);
		expect(first.body.status).toBe("starting");
		expect(second.body).toEqual(first.body);
		expect(terminal.opened).toHaveLength(1);
	});

	test("says why it won't start one, in order, and starts nothing", async () => {
		const { state, terminal, base, phone, project } = await desk({ prompts: false });
		const pairingSigner = (phone.device as unknown as { signer: Signer }).signer;

		expect((await phone.launch(project, "hi")).body).toMatchObject({ status: "rejected", reason: "prompts_off" });
		state.updateConfig({ prompts: true });
		state.allowPrompts("Test iPhone", false);
		expect((await phone.launch(project, "hi")).body).toMatchObject({ reason: "device_not_allowed" });
		state.allowPrompts("Test iPhone", true);

		// Signed with the pairing key, which needs no Face ID; stale; or for a different text, folder or agent.
		expect((await phone.launch(project, "hi", {}, pairingSigner)).body).toMatchObject({ reason: "bad_signature" });
		expect((await phone.launch(project, "hi", { issuedAt: Date.now() - 6 * 60 * 1000 })).body).toMatchObject({ reason: "bad_signature" });
		const signed = await phone.submission(project, "ls");
		const sent = (changed: Partial<LaunchSubmission>) => phone.device.call(base, "POST", "/v1/sessions", JSON.stringify({ ...signed, ...changed }));
		expect((await sent({ text: "rm -rf ~" })).body).toMatchObject({ reason: "bad_signature" });
		expect((await sent({ projectId: "A".repeat(22) })).body).toMatchObject({ reason: "bad_signature" });
		expect((await sent({ agent: "pi" })).body).toMatchObject({ reason: "bad_signature" });
		expect((await phone.launch(project, "hi", { deviceId: "someone-else" })).body).toMatchObject({ reason: "bad_signature" });

		expect((await phone.launch(project, "   ")).body).toMatchObject({ reason: "empty" });
		expect((await phone.launch(project, "x".repeat(8001))).body).toMatchObject({ reason: "too_long" });
		expect((await phone.launch("A".repeat(22), "hi")).body).toMatchObject({ reason: "unknown_project" });
		expect((await phone.launch(project, "hi", { agent: "pi" })).body).toMatchObject({ reason: "agent_unavailable" });
		terminal.installed = false;
		expect((await phone.launch(project, "hi")).body).toMatchObject({ reason: "no_terminal_host" });

		// A path, a made-up agent or a missing field isn't a request at all.
		expect((await sent({ projectId: "/etc" })).status).toBe(400);
		expect((await sent({ agent: "bash" as AgentKind })).status).toBe(400);
		expect((await phone.device.call(base, "POST", "/v1/sessions", "{}")).status).toBe(400);
		expect(terminal.opened).toEqual([]);

		const outcomes = readAudit(state.home, 20).filter(entry => entry.kind === "launch").map(entry => entry.outcome);
		expect(outcomes).toContain("unknown_project");
		expect(outcomes).toContain("no_terminal_host");
		expect(readAudit(state.home, 20).some(entry => entry.text)).toBe(false);
	});

	test("a session names its folder as the folder list does, so two folders with one name stay apart", async () => {
		const { state, base, phone, sessions, project } = await desk();
		const twin = path.join(tempHome(), "shop-api");
		fs.mkdirSync(twin);
		const second = await agentWindow(state, "s-twin", { cwd: twin });
		second.run("First", "Done.");

		const listed = await waitFor(() => (sessions().length === 2 ? sessions() : undefined));
		const ids = Object.fromEntries(listed.map(session => [session.sessionId, session.projectId]));
		expect(ids).toEqual({ "s-desk": project, "s-twin": projectId(twin) });
		expect(ids["s-desk"]).not.toBe(ids["s-twin"]);
		expect(listed.map(session => session.project)).toEqual(["shop-api", "shop-api"]);

		const folders = (await phone.device.call(base, "GET", "/v1/projects")).body.projects as { projectId: string; name: string }[];
		expect(folders.map(folder => folder.name)).toEqual(["shop-api", "shop-api"]);
		expect(folders.map(folder => folder.projectId).sort()).toEqual([project, projectId(twin)].sort());
		expect(JSON.stringify(listed)).not.toContain(twin);
	});

	test("a folder that's gone, or that /pager projects forget took off the list, can't be started in", async () => {
		const { state, folder, terminal, base, phone, project } = await desk();
		expect(new ProjectStore(state.home).forget("SHOP-API")).toHaveLength(1);
		expect((await phone.device.call(base, "GET", "/v1/projects")).body.projects).toEqual([]);
		expect((await phone.launch(project, "hi")).body).toMatchObject({ reason: "unknown_project" });

		new ProjectStore(state.home).record(folder, "omp");
		fs.rmSync(folder, { recursive: true });
		expect((await phone.device.call(base, "GET", "/v1/projects")).body.projects).toEqual([]);
		expect((await phone.launch(project, "hi")).body).toMatchObject({ reason: "unknown_project" });
		expect(terminal.opened).toEqual([]);
	});

	test("a sixth open session is refused until one ends, and only phone-started sessions can be ended", async () => {
		const { state, terminal, base, phone, sessions, project } = await desk();
		for (let index = 0; index < 5; index++) expect((await phone.launch(project, `Task ${index}`)).body.status).toBe("starting");
		const started = await waitFor(() => {
			const open = sessions().filter(session => session.launchId && session.state !== "ended");
			return open.length === 5 ? open : undefined;
		});
		expect((await phone.launch(project, "One more")).body).toMatchObject({ status: "rejected", reason: "too_many" });
		expect(terminal.opened).toHaveLength(5);

		// The session someone started at the desk isn't the phone's to close.
		expect((await phone.end("s-desk")).body).toEqual({ status: "rejected", sessionId: "s-desk", reason: "not_launched" });
		expect((await phone.end("s-nope")).body).toMatchObject({ reason: "unknown_session" });
		const pairingSigner = (phone.device as unknown as { signer: Signer }).signer;
		expect((await phone.end(started[0]!.sessionId, pairingSigner)).body).toMatchObject({ reason: "bad_signature" });
		state.allowPrompts("Test iPhone", false);
		expect((await phone.end(started[0]!.sessionId)).body).toMatchObject({ reason: "device_not_allowed" });
		state.allowPrompts("Test iPhone", true);
		expect(terminal.windows.size).toBe(5);

		const ended = await phone.end(started[0]!.sessionId);
		expect(ended.signed).toBe(true);
		expect(ended.body).toEqual({ status: "ended", sessionId: started[0]!.sessionId, at: expect.any(String) });
		expect(terminal.windows.size).toBe(4);
		await waitFor(() => sessions().find(session => session.sessionId === started[0]!.sessionId)?.state === "ended");
		// Ending it again is no error, and logs nothing more.
		expect((await phone.end(started[0]!.sessionId)).body.status).toBe("ended");
		expect(readAudit(state.home, 30).filter(entry => entry.kind === "end")).toMatchObject([{ device: "Test iPhone", sessionId: started[0]!.sessionId, project: "shop-api", outcome: "ended" }]);

		// A place is free again.
		expect((await phone.launch(project, "One more")).body.status).toBe("starting");
		expect((await phone.device.call(base, "POST", "/v1/sessions/s-desk/end", "{}")).status).toBe(400);
	});

	test("a window whose agent never comes up is closed, and the retry hears it failed", async () => {
		const { state, terminal, base, phone, sessions, project } = await desk();
		terminal.silent = true;
		const submission = await phone.submission(project, "Run the tests");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(started.body.status).toBe("starting");
		expect(terminal.windows.size).toBe(1);

		await waitFor(() => terminal.windows.size === 0);
		const retry = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(retry.body).toEqual({ status: "rejected", idempotencyKey: submission.idempotencyKey, reason: "failed" });
		expect(terminal.opened).toHaveLength(1);
		expect(sessions().some(session => session.launchId)).toBe(false);
		expect(readAudit(state.home, 5).map(entry => entry.outcome).slice(0, 2)).toEqual(["failed", "starting"]);
		expect(fs.readFileSync(path.join(state.home, "launches.json"), "utf8")).not.toContain(started.body.launchId);
	});

	test("a window that comes to lead later answers a retry with the first start, not a second session", async () => {
		const { state, terminal, base, phone, project } = await desk();
		const submission = await phone.submission(project, "Run the tests");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(started.body.status).toBe("starting");
		await waitFor(() => new LaunchStore(state.home).find(started.body.launchId)?.admitted);

		// The leader that took it is gone, and with it what it kept in memory. The next one has the same files
		// and the same terminal.
		const leaderAt = (now: () => number = Date.now) => {
			const launches = new Launches({ state, gate: new PromptGate(state, now), host: terminal.host, projects: new ProjectStore(state.home), store: new LaunchStore(state.home), waitMs: 1000 });
			cleanup.push(() => launches.stop());
			return launches;
		};
		const next = () => leaderAt();
		const device = state.device(phone.device.deviceId)!;
		expect(await next().launch(submission, device)).toEqual(started.body);
		expect(terminal.opened).toHaveLength(1);
		// Even once the signature has aged: it is the same request, so it gets the same answer.
		expect(await leaderAt(() => Date.now() + 10 * 60 * 1000).launch(submission, device)).toEqual(started.body);
		expect(terminal.opened).toHaveLength(1);
		// Another key is another start.
		const other = await next().launch(await phone.submission(project, "Run the tests"), device);
		expect(other).toMatchObject({ status: "starting" });
		expect(terminal.opened).toHaveLength(2);
	});

	test("a window its leader left before it took the prompt makes way for the retry", async () => {
		const { state, terminal, base, phone, project } = await desk({}, PATIENT);
		terminal.silent = true;
		const submission = await phone.submission(project, "Run the tests");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(started.body.status).toBe("starting");
		const stranded = terminal.opened[0]!.name;

		// The next leader doesn't have the prompt that window was waiting for. The retry brings it again.
		terminal.silent = false;
		const next = new Launches({ state, gate: new PromptGate(state), host: terminal.host, projects: new ProjectStore(state.home), store: new LaunchStore(state.home), waitMs: 1000 });
		cleanup.push(() => next.stop());
		const again = await next.launch(submission, state.device(phone.device.deviceId)!);
		expect(again).toMatchObject({ status: "starting", idempotencyKey: submission.idempotencyKey });
		expect(again).not.toEqual(started.body);
		expect(terminal.opened).toHaveLength(2);
		expect(terminal.windows.has(stranded)).toBe(false);
		expect(terminal.windows.size).toBe(1);
		const records = new LaunchStore(state.home).list();
		expect(records.map(record => record.name)).toEqual([terminal.opened[1]!.name]);
	});

	test("a start whose leader left between handing the prompt over and hearing it was taken isn't called started", async () => {
		const { state, terminal, leader, base, phone, project } = await desk({}, PATIENT);
		terminal.silent = true;
		const submission = await phone.submission(project, "Run the tests");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		// The window collected its prompt, and that is the last anyone heard.
		expect((await leader.bridge.collectLaunch(started.body.launchId, "s-lost"))?.prompt.text).toBe("Run the tests");
		expect(new LaunchStore(state.home).find(started.body.launchId)).toMatchObject({ sessionId: "s-lost" });

		terminal.silent = false;
		const next = (listed: (launchId: string) => boolean) => {
			const launches = new Launches({ state, gate: new PromptGate(state), host: terminal.host, projects: new ProjectStore(state.home), store: new LaunchStore(state.home), waitMs: 1000, listed });
			cleanup.push(() => launches.stop());
			return launches;
		};
		const device = state.device(phone.device.deviceId)!;
		// Its session shows as that start: the agent took the prompt, so the retry gets the first answer.
		expect(await next(launchId => launchId === started.body.launchId).launch(submission, device)).toEqual(started.body);
		expect(terminal.opened).toHaveLength(1);
		expect(new LaunchStore(state.home).find(started.body.launchId)?.admitted).toBe(true);
	});

	test("a start nobody can vouch for after its leader left is started again, not reported as running", async () => {
		const { state, terminal, leader, base, phone, project } = await desk({}, PATIENT);
		terminal.silent = true;
		const submission = await phone.submission(project, "Run the tests");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect((await leader.bridge.collectLaunch(started.body.launchId, "s-lost"))?.prompt.text).toBe("Run the tests");
		const first = terminal.opened[0]!.name;

		terminal.silent = false;
		const next = new Launches({ state, gate: new PromptGate(state), host: terminal.host, projects: new ProjectStore(state.home), store: new LaunchStore(state.home), waitMs: 1000, listed: () => false });
		cleanup.push(() => next.stop());
		const again = await next.launch(submission, state.device(phone.device.deviceId)!);
		expect(again).toMatchObject({ status: "starting", idempotencyKey: submission.idempotencyKey });
		expect(again).not.toEqual(started.body);
		expect(terminal.windows.has(first)).toBe(false);
		expect(terminal.opened).toHaveLength(2);
		expect(new LaunchStore(state.home).list().map(record => record.name)).toEqual([terminal.opened[1]!.name]);
	});

	test("a window that hears of its agent's answer only after the leader changed still settles the start", async () => {
		const { state, terminal, leader, base, phone, project } = await desk({}, PATIENT);
		terminal.silent = true;
		const taken = await phone.submission(project, "Run the tests");
		const refused = await phone.submission(project, "Tidy the README");
		const first = (await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(taken))).body;
		const second = (await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(refused))).body;
		await leader.bridge.collectLaunch(first.launchId, "s-one");
		await leader.bridge.collectLaunch(second.launchId, "s-two");

		const next = new Launches({ state, gate: new PromptGate(state), host: terminal.host, projects: new ProjectStore(state.home), store: new LaunchStore(state.home), waitMs: 1000, listed: () => false });
		cleanup.push(() => next.stop());
		next.settle(first.launchId, true);
		next.settle(second.launchId, false);
		const device = state.device(phone.device.deviceId)!;
		expect(await next.launch(taken, device)).toEqual(first);
		expect(await next.launch(refused, device)).toEqual({ status: "rejected", idempotencyKey: refused.idempotencyKey, reason: "failed" });
		expect(new LaunchStore(state.home).list().map(record => record.launchId)).toEqual([first.launchId]);
		expect(terminal.opened).toHaveLength(2);
	});

	test("only the window that was started gets the prompt, and only once", async () => {
		const { terminal, leader, base, phone, project } = await desk();
		terminal.silent = true;
		const started = await phone.launch(project, "Secret plan");
		const launchId = started.body.launchId as string;
		// A window that guesses doesn't get it.
		expect(await leader.bridge.collectLaunch("A".repeat(22), "s-x")).toBeUndefined();
		expect((await leader.bridge.collectLaunch(launchId, "s-real"))?.prompt.text).toBe("Secret plan");
		expect(await leader.bridge.collectLaunch(launchId, "s-again")).toBeUndefined();
	});

	test("a session whose agent turns the first prompt down never reads as started", async () => {
		const { terminal, base, phone, sessions, project } = await desk();
		const stream = await phone.device.stream(base);
		cleanup.push(() => stream.close());
		await stream.next("snapshot");
		// It already has a turn, so it is listed before the prompt reaches it.
		terminal.resumedAndRefusing = true;
		const submission = await phone.submission(project, "Ship it");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(started.body.status).toBe("starting");

		await waitFor(() => terminal.windows.size === 0);
		const retry = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(retry.body).toEqual({ status: "rejected", idempotencyKey: submission.idempotencyKey, reason: "failed" });
		// The device waits for a session carrying its launch id: none ever did, so its words are still its own.
		const sessionId = `s-${terminal.opened[0]!.name}`;
		await waitFor(() => stream.events.some(event => event.type === "session" && event.session.sessionId === sessionId));
		expect(stream.events.some(event => event.type === "session" && (event.session as WireSession).launchId)).toBe(false);
		expect(sessions().some(session => session.launchId || session.startedBy)).toBe(false);
	});

	test("a window that turns the prompt down before its opening returns still reads as failed", async () => {
		const { terminal, base, phone, sessions, project } = await desk({}, PATIENT);
		terminal.resumedAndRefusing = true;
		// A terminal slow to say the window is open: by then the window has come up, been refused and been closed.
		const open = terminal.host.open;
		terminal.host.open = async window => {
			await open(window);
			await waitFor(() => terminal.windows.size === 0);
		};
		const submission = await phone.submission(project, "Ship it");
		const failed = { status: "rejected", idempotencyKey: submission.idempotencyKey, reason: "failed" };
		expect((await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission))).body).toEqual(failed);
		expect(terminal.opened).toHaveLength(1);
		// The retry hears the same, and opens nothing.
		expect((await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission))).body).toEqual(failed);
		expect(terminal.opened).toHaveLength(1);
		expect(sessions().some(session => session.launchId || session.startedBy)).toBe(false);
	});

	test("a window that takes the prompt before its opening returns reads as starting, and stays open", async () => {
		const { state, terminal, base, phone, sessions, project } = await desk({}, { ...FAST_TIMING, launchWaitMs: 150 });
		const open = terminal.host.open;
		terminal.host.open = async window => {
			await open(window);
			await waitFor(() => new LaunchStore(state.home).list().some(record => record.admitted));
		};
		const submission = await phone.submission(project, "Ship it");
		const started = await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission));
		expect(started.body).toMatchObject({ status: "starting" });
		// Past the wait a window that never took its prompt would be closed: this one took it.
		await new Promise(resolve => setTimeout(resolve, 300));
		expect(terminal.windows.size).toBe(1);
		expect(sessions().some(session => session.launchId === started.body.launchId)).toBe(true);
		expect((await phone.device.call(base, "POST", "/v1/sessions", JSON.stringify(submission))).body).toEqual(started.body);
	});

	test("devices hear of a started session over the event stream", async () => {
		const { base, phone, project } = await desk();
		const stream = await phone.device.stream(base);
		cleanup.push(() => stream.close());
		await stream.next("snapshot");
		const started = await phone.launch(project, "Ship it");
		const event = await waitFor(() => stream.events.find(candidate => candidate.type === "session" && (candidate.session as WireSession).launchId === started.body.launchId), 5000);
		expect(event.type === "session" && event.session.startedBy).toEqual({ kind: "device", deviceName: "Test iPhone" });
		expect(stream.badSignatures).toBe(0);
	});
});

/**
 * The real thing: real `tmux`, a real Oh My Pi and a real Pi (each with a scripted model), started from a
 * signed request. Skipped where tmux isn't installed.
 */
describe.skipIf(!TMUX)("sessions a device starts, in real tmux", () => {
	async function realDesk() {
		const temp = tempHome();
		const work = path.join(temp, "shop-api");
		fs.mkdirSync(work);
		const state = await testState({
			prompts: true,
			launchCommands: {
				omp: [
					process.execPath,
					path.join(ROOT, "node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"),
					"--no-session",
					"--no-extensions",
					"--no-skills",
					"--no-lsp",
					"--offline",
					"-e",
					path.join(ROOT, "omp/index.ts"),
					"-e",
					path.join(ROOT, "test/integration/omp-faux-model.ts"),
					"--model",
					"faux/faux-1",
				],
				pi: [
					"node",
					path.join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
					"--no-session",
					"-e",
					path.join(ROOT, "pi/index.ts"),
					"-e",
					path.join(ROOT, "test/integration/faux-model.ts"),
					"--provider",
					"faux",
					"--model",
					"faux-1",
				],
			},
		});
		// A tmux server of this test's own, whose windows find this test's Pied Pager home.
		const socket = `pp-test-${process.pid}-${Date.now().toString(36)}`;
		const env = { ...process.env, HOME: temp, PIED_PAGER_HOME: state.home, PI_CODING_AGENT_DIR: path.join(temp, "agent"), PI_OFFLINE: "1" };
		const host = new TmuxHost(state, socket, () => env);
		cleanup.push(() => {
			try {
				execFileSync(TMUX!, ["-L", socket, "kill-server"], { stdio: "ignore" });
			} catch {}
		});
		const leader = await agentWindow(state, "s-desk", { cwd: work, launcher: host, timing: { ...FAST_TIMING, launchWaitMs: 60_000 } });
		leader.run("First", "Done.");
		new ProjectStore(state.home).record(work, "pi");
		const base = leader.bridge.urls()[0]!;
		const phone = await allowedPhone(state, base);
		const sessions = () => leader.bridge.leading!.listSessions();
		const pane = (name: string) => {
			try {
				return execFileSync(TMUX!, ["-L", socket, "capture-pane", "-p", "-t", `=${name}:`], { encoding: "utf8" });
			} catch {
				return "";
			}
		};
		return { state, work, host, socket, leader, base, phone, sessions, pane, project: projectId(work) };
	}

	for (const agent of ["omp", "pi"] as const) {
		test(
			`${agent === "omp" ? "Oh My Pi" : "Pi"} starts in the folder, takes the prompt as its first turn, and ends when told`,
			async () => {
				const { work, host, socket, base, phone, sessions, pane, project } = await realDesk();
				expect((await phone.device.call(base, "GET", "/v1/projects")).body.projects).toMatchObject([{ projectId: project, name: "shop-api", agents: ["pi", "omp"], lastAgent: "pi" }]);
				const text = "Say hello from the phone";
				const started = await phone.launch(project, text, { agent });
				expect(started.body.status).toBe("starting");
				const [name] = await host.names();
				expect(name).toMatch(/^pp-shop-api-[0-9a-f]{4}$/);

				// The process list never shows the prompt: tmux got the agent's own arguments and a launch id.
				// A busy computer's list can pass Node's default limit of 1 MB.
				const processes = execFileSync("ps", ["-eo", "args"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
				expect(processes).toContain(socket);
				expect(processes).not.toContain(text);

				let session: WireSession | undefined;
				try {
					session = await waitFor(() => sessions().find(candidate => candidate.launchId === started.body.launchId), 60_000);
				} catch (error) {
					throw new Error(`The session never listed. Its window showed:\n${pane(name!)}`, { cause: error });
				}
				expect(session).toMatchObject({ agent, project: "shop-api", startedBy: { kind: "device", deviceName: "Test iPhone" } });

				let turns: { prompt?: string }[] = [];
				for (const deadline = Date.now() + 30_000; turns[0]?.prompt !== text && Date.now() < deadline; await Bun.sleep(50)) {
					turns = (await phone.device.call(base, "GET", `/v1/sessions/${encodeURIComponent(session!.sessionId)}/turns`)).body.turns ?? [];
				}
				expect(turns[0]).toMatchObject({ prompt: text, from: { kind: "device", deviceName: "Test iPhone" } });
				// It runs where the folder is.
				expect(fs.realpathSync(execFileSync(TMUX!, ["-L", socket, "display-message", "-p", "-t", `=${name}:`, "#{pane_current_path}"], { encoding: "utf8" }).trim())).toBe(fs.realpathSync(work));

				expect((await phone.end(session!.sessionId)).body).toMatchObject({ status: "ended", sessionId: session!.sessionId });
				expect(await host.names()).toEqual([]);
				await waitFor(() => sessions().find(candidate => candidate.sessionId === session!.sessionId)?.state === "ended", 15_000);
			},
			120_000,
		);
	}
});
