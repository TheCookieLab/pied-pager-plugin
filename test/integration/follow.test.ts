/**
 * Follow through end to end: real Oh My Pi and Pi processes over RPC, scripted models, a real Git project
 * whose checks really run, and a paired iPhone reading the session.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Subprocess, spawn } from "bun";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PendingRequest, WireFollow, WireSession } from "../../core/protocol";
import { HostState } from "../../core/state";
import { freePort, hostFetch, TestDevice, tempHome, waitFor } from "../helpers";
import type { FollowScriptStep } from "./follow-script";

const ROOT = path.resolve(import.meta.dir, "../..");
const OMP_CLI = path.join(ROOT, "node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js");
const PI_CLI = path.join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

type Agent = "omp" | "pi";
type Line = Record<string, any>;

const EDIT: FollowScriptStep = { bash: ["echo '// more' >> csv.js"] };
const CHECK: FollowScriptStep = { bash: ["npm test"] };
const LIST: FollowScriptStep = { list: { outcomes: [{ id: "quoted", outcome: "Quoted commas import correctly", check: "npm test" }] } };
const DONE: FollowScriptStep = { say: "All done." };

class Window {
	readonly lines: Line[] = [];
	private sent = 0;
	private constructor(
		readonly child: Subprocess<"pipe", "pipe", "pipe">,
		readonly work: string,
		readonly state: HostState,
		readonly phone: TestDevice,
		readonly baseUrl: string,
	) {}

	static async start(agent: Agent, script: FollowScriptStep[], options: { plus?: boolean; overlay?: string; answer?: string } = {}): Promise<Window> {
		const temp = tempHome();
		const home = path.join(temp, "pied-pager");
		const work = path.join(temp, "work");
		fs.mkdirSync(home);
		fs.mkdirSync(work);
		// The tests pass until csv.js says "bug"; `slow` in it makes them take a while.
		fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "work", scripts: { test: "node check.js" } }));
		fs.writeFileSync(
			path.join(work, "check.js"),
			'const text = require("fs").readFileSync("csv.js", "utf8");\nsetTimeout(() => { if (text.includes("bug")) console.log(text); process.exit(text.includes("bug") ? 1 : 0); }, text.includes("slow") ? 3300 : 0);\n',
		);
		fs.writeFileSync(path.join(work, "csv.js"), "// csv\n");
		for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "start"]]) execFileSync("git", args, { cwd: work });

		const port = freePort();
		fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hostName: "Follow Mac", port, listen: "loopback", summaries: false }));
		const state = await HostState.open(home);
		const phone = await TestDevice.create("Test iPhone");
		state.addDevice({ deviceId: phone.deviceId, name: phone.name, publicKey: phone.publicKey, pairedAt: new Date().toISOString() });

		const overlay = path.join(temp, "overlay.yml");
		if (options.overlay) fs.writeFileSync(overlay, options.overlay);
		const command =
			agent === "omp"
				? [process.execPath, OMP_CLI, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-lsp", "--offline", ...(options.overlay ? ["--config", overlay] : []), "-e", path.join(ROOT, "omp/index.ts"), "-e", path.join(ROOT, "test/integration/follow-omp-model.ts"), "--model", "faux/faux-1"]
				: ["node", PI_CLI, "--mode", "rpc", "--no-session", "-e", path.join(ROOT, "pi/index.ts"), "-e", path.join(ROOT, "test/integration/follow-pi-model.ts"), "--provider", "faux", "--model", "faux-1"];
		const child = spawn(command, {
			cwd: work,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, HOME: temp, PI_CODING_AGENT_DIR: path.join(temp, "agent"), PI_OFFLINE: "1", PIED_PAGER_HOME: home, PIED_PAGER_RPC_SESSIONS: "1", PIED_PAGER_TEST_SCRIPT: JSON.stringify(script), ...(options.answer ? { PIED_PAGER_TEST_ANSWER: options.answer } : {}) },
		});
		const window = new Window(child, work, state, phone, `https://127.0.0.1:${port}`);
		running.push(window);
		void window.read();
		const host = await window.poll(async () => {
			const response = await hostFetch(`${window.baseUrl}/v1/host`).catch(() => undefined);
			return response?.ok ? ((await response.json()) as { hostPublicKey: string }) : undefined;
		});
		phone.hostPublicKey = host.hostPublicKey;
		if (options.plus ?? true) {
			const until = new Date(Date.now() + 86_400_000).toISOString();
			expect((await phone.call(window.baseUrl, "POST", "/v1/plus", JSON.stringify({ until }))).body).toEqual({ until });
		}
		return window;
	}

	async poll<T>(check: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = await check();
			if (value !== undefined) return value;
			if (Date.now() > deadline) throw new Error(`Timed out. Last lines:\n${this.lines.slice(-8).map(line => JSON.stringify(line).slice(0, 400)).join("\n")}`);
			await Bun.sleep(50);
		}
	}

	private async read(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of this.child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let index: number;
			while ((index = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line.startsWith("{")) this.lines.push(JSON.parse(line));
			}
		}
	}

	send(message: Line): void {
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
		this.child.stdin.flush();
	}

	prompt(message: string): void {
		this.send({ id: `p-${++this.sent}`, type: "prompt", message });
	}

	/** `/pager follow`, confirmed (or not) in the terminal. */
	async follow(confirmed = true): Promise<void> {
		this.prompt("/pager follow");
		const dialog = await waitFor(() => this.lines.find(line => line.type === "extension_ui_request" && line.method === "confirm"), 15_000);
		expect(dialog.title).toStartWith("🧭 Follow a task in ");
		expect(dialog.message).toContain("20 at most. It gets no new permissions.");
		this.send({ type: "extension_ui_response", id: dialog.id, confirmed });
		await this.notice(confirmed ? "🧭 Ready." : "👍 Not following");
	}

	notice(start: string): Promise<Line> {
		return waitFor(() => this.lines.find(line => line.method === "notify" && String(line.message).startsWith(start)), 15_000);
	}

	async session(): Promise<WireSession | undefined> {
		const { sessions } = (await this.phone.call(this.baseUrl, "GET", "/v1/sessions")).body as { sessions: WireSession[] };
		return sessions[0];
	}

	/** The iPhone picks an option of the open question by its words. */
	async pick(label: string): Promise<void> {
		const request = await this.poll(async () => ((await this.phone.call(this.baseUrl, "GET", "/v1/requests")).body.requests as PendingRequest[]).find(open => open.state === "open"));
		const field = request.form.fields[0]!;
		const value = field.kind === "choice" ? field.options.find(option => option.label === label)?.value : undefined;
		expect(value).toBeDefined();
		expect(await this.phone.answer(this.baseUrl, request.requestId, request.revision, { [field.name]: value })).toMatchObject({ status: "accepted" });
	}

	/** The outcome, once the run settled with one. */
	outcome(): Promise<WireFollow> {
		return this.poll(async () => {
			const session = await this.session();
			return session?.state === "resting" && session.follow && session.follow.state !== "following" ? session.follow : undefined;
		});
	}

	reminders(): number {
		try {
			return fs.readFileSync(path.join(this.state.home, "audit.jsonl"), "utf8").split("\n").filter(line => line.includes('"reminder"')).length;
		} catch {
			return 0;
		}
	}

	stop(): void {
		this.child.kill("SIGKILL");
	}
}

const running: Window[] = [];
afterEach(() => {
	for (const window of running.splice(0)) window.stop();
});

async function followed(agent: Agent, script: FollowScriptStep[], options?: { overlay?: string }): Promise<{ window: Window; outcome: WireFollow }> {
	const window = await Window.start(agent, script, options);
	await window.follow();
	window.prompt("Fix the CSV import");
	return { window, outcome: await window.outcome() };
}

describe.each(["omp", "pi"] as const)("following a task in a real agent (%s)", agent => {
	test("a current pass is the outcome, and the agent isn't sent back", async () => {
		const { window, outcome } = await followed(agent, [LIST, EDIT, CHECK, DONE]);
		expect(outcome).toMatchObject({ state: "passed", steps: ["changed", "checked"], afterAnswer: false, outcomes: [{ title: "Quoted commas import correctly", state: "passed" }] });
		expect(window.reminders()).toBe(0);
	}, 60_000);

	test("from the request alone: two checks, a real failure, a repair and a late edit, with no nudge from the user", async () => {
		const build = "node -e 'process.exit(require(\"fs\").existsSync(\"built.js\") ? 0 : 1)'";
		const { window, outcome } = await followed(agent, [
			DONE, // stops without a list
			{ list: { outcomes: [...LIST.list!.outcomes!, { id: "build", outcome: "The app still builds", check: build }] } },
			{ bash: ["echo bug >> csv.js"] },
			CHECK,
			DONE, // stops on a failure
			{ bash: ["echo '// fixed' > csv.js"] },
			CHECK,
			DONE, // the build never ran
			{ bash: [build] },
			{ bash: ["echo built > built.js"] },
			{ bash: [build] },
			DONE, // the tests ran before that edit
			CHECK,
			DONE,
		]);
		expect(outcome).toMatchObject({ state: "passed", continued: 4, outcomes: [{ state: "passed" }, { title: "The app still builds", state: "passed" }] });
		expect(window.reminders()).toBe(4);
		// A new prompt clears the old outcome.
		window.prompt("Something else");
		await window.poll(async () => ((await window.session())?.follow === undefined ? true : undefined));
	}, 90_000);

	test("without npm, the feature itself is exercised, and what can't be is said", async () => {
		const works = "node -e 'require(\"assert\")(require(\"fs\").readFileSync(\"csv.js\", \"utf8\").includes(\"more\"))'";
		const { outcome } = await followed(agent, [
			{ bash: ["git rm -q package.json check.js"] },
			{ list: { outcomes: [{ id: "works", outcome: "Quoted commas import", check: works }, { id: "mac", outcome: "It builds on a Mac", check: "xcodebuild build" }] } },
			EDIT,
			{ bash: [works] },
			{ list: { blocked: [{ id: "mac", reason: "Xcode isn't here", needs: "Build it once on a Mac" }] } },
			DONE,
		]);
		expect(outcome).toMatchObject({ state: "unconfirmed", reason: "blocked", outcomes: [{ state: "passed" }, { title: "It builds on a Mac", state: "blocked", needs: "Build it once on a Mac" }] });
		expect(outcome.continued).toBeUndefined();
	}, 60_000);

	test("an agent that gets nowhere is sent back once, then let go", async () => {
		const { window, outcome } = await followed(agent, [LIST, CHECK, EDIT, DONE, DONE]);
		expect(outcome).toMatchObject({ state: "unconfirmed", reason: "outdated", ending: "stalled" });
		expect(window.reminders()).toBe(1);
	}, 60_000);

	test("the same failure isn't chased twice", async () => {
		const { window, outcome } = await followed(agent, [LIST, { bash: ["echo bug >> csv.js"] }, CHECK, DONE, CHECK, DONE]);
		expect(outcome).toMatchObject({ state: "failed", ending: "stalled" });
		expect(outcome.reason).toBeUndefined();
		expect(window.reminders()).toBe(1);
	}, 60_000);

	const BUILD = "node -e 'process.exit(1)'";
	const TWO: FollowScriptStep = { list: { outcomes: [...LIST.list!.outcomes!, { id: "build", outcome: "The app still builds", check: BUILD }] } };
	const TAKE_OUT = "Take out: The app still builds";

	async function answering(script: FollowScriptStep[], label: string): Promise<{ window: Window; outcome: WireFollow }> {
		const window = await Window.start(agent, script, agent === "omp" ? { answer: label } : {});
		await window.follow();
		window.prompt("Fix the CSV import");
		if (agent === "pi") await window.pick(label);
		return { window, outcome: await window.outcome() };
	}

	test("an answer that's never taken up leaves the task unconfirmed; saying it changes nothing settles it", async () => {
		const ask: FollowScriptStep = { ask: { question: "Tabs or spaces?", options: ["Tabs", "Spaces"] } };
		const ignored = await answering([LIST, CHECK, ask, DONE, DONE], "Tabs");
		expect(ignored.outcome).toMatchObject({ state: "unconfirmed", ending: "stalled", outcomes: [{ state: "passed" }] });
		expect(ignored.window.reminders()).toBe(1);
		const settled = await answering([LIST, CHECK, ask, { list: { unchanged: true } }, DONE], "Tabs");
		expect(settled.outcome).toMatchObject({ state: "passed" });
		expect(settled.window.reminders()).toBe(0);
	}, 90_000);

	test("a failing outcome comes off only when the user picks that", async () => {
		const script: FollowScriptStep[] = [TWO, CHECK, { bash: [BUILD] }, { list: { offer: [{ id: "build" }] } }, { ask: { question: "The build fails. Go on without it?", options: [TAKE_OUT, "Keep it"] } }, { list: { unchanged: true } }, DONE, DONE];
		const kept = await answering(script, "Keep it");
		expect(kept.outcome).toMatchObject({ state: "failed", outcomes: [{ state: "passed" }, { state: "failed" }] });
		const taken = await answering(script, TAKE_OUT);
		expect(taken.outcome).toMatchObject({ state: "passed", outcomes: [{ title: "Quoted commas import correctly", state: "passed" }] });
		expect(taken.outcome.outcomes).toHaveLength(1);
	}, 90_000);

	test("a pull request lookup isn't taken as a check, even beside one that passes", async () => {
		const { outcome } = await followed(agent, [{ list: { outcomes: [...LIST.list!.outcomes!, { id: "merge", outcome: "It is merged", check: "gh pr view --json state" }] } }, CHECK, DONE, DONE]);
		expect(outcome).toMatchObject({ state: "unconfirmed", reason: "not_run", ending: "stalled", outcomes: [{ state: "passed" }, { title: "It is merged", state: "open" }] });
	}, 60_000);

	test("a piped run doesn't count", async () => {
		const { outcome } = await followed(agent, [LIST, { bash: ["npm test 2>&1 | tail -5"] }, DONE, DONE]);
		expect(outcome).toMatchObject({ state: "unconfirmed", reason: "not_run", steps: ["reminded"] });
	}, 60_000);

	test("aborting ends it as stopped", async () => {
		const window = await Window.start(agent, [{ bash: ["sleep 20"] }, DONE]);
		await window.follow();
		window.prompt("Fix it");
		await waitFor(() => window.lines.find(line => line.type === "tool_execution_start"), 15_000);
		window.send({ id: "stop", type: "abort" });
		expect(await window.outcome()).toMatchObject({ state: "unconfirmed", reason: "stopped" });
		expect(window.reminders()).toBe(0);
	}, 60_000);

	test("killed after it was sent back, the session comes back as a closed window", async () => {
		const window = await Window.start(agent, [LIST, CHECK, EDIT, DONE, { bash: ["sleep 20"] }]);
		await window.follow();
		window.prompt("Fix it");
		await window.poll(async () => (window.reminders() === 1 ? true : undefined));
		const { sessionId } = (await window.session())!;
		window.stop();
		const { SessionStore } = await import("../../core/sessions");
		const store = new SessionStore(window.state.home);
		expect(store.load(sessionId)?.session.follow).toMatchObject({ state: "following" });
		expect(store.load(sessionId)?.session.follow?.steps).toContain("reminded");
		const ended = store.markEnded(store.load(sessionId)!.session);
		expect(ended.follow).toMatchObject({ state: "unconfirmed", reason: "window_closed" });
	}, 60_000);

	test("needs Plus and a yes", async () => {
		const window = await Window.start(agent, [CHECK, DONE], { plus: false });
		window.prompt("/pager follow");
		expect((await window.notice("🧭 Follow through is part of Plus")).message).toContain("open Pied Pager on your iPhone once");
		window.state.setPlus(window.phone.deviceId, new Date(Date.now() + 60_000).toISOString());
		await window.follow(false);
		window.prompt("Fix it");
		await window.poll(async () => ((await window.session())?.state === "resting" ? true : undefined));
		expect((await window.session())?.follow).toBeUndefined();
	}, 60_000);
});

test("the computer keeps a device's Plus date with its pairing, and refuses anything else", async () => {
	const window = await Window.start("omp", [], { plus: false });
	const { phone, baseUrl, state } = window;
	const plus = (body: unknown) => phone.call(baseUrl, "POST", "/v1/plus", JSON.stringify(body));
	for (const bad of [{}, { until: 5 }, { until: "soon" }, { until: "" }]) expect((await plus(bad)).status).toBe(400);
	expect((await (await TestDevice.create()).call(baseUrl, "POST", "/v1/plus", JSON.stringify({ until: null }))).status).toBe(401);

	await plus({ until: "2020-01-01T00:00:00Z" });
	expect(state.plusLive()).toBe(false);
	await plus({ until: new Date(Date.now() + 60_000).toISOString() });
	expect(state.plusLive()).toBe(true);
	expect(await plus({ until: null })).toMatchObject({ status: 200, body: { until: null }, signed: true });
	expect(state.plusLive()).toBe(false);
}, 60_000);

describe("only Oh My Pi", () => {
	test("its own limit on extra turns is respected, and said", async () => {
		// Each turn fails differently, so there would always be a reason to go on.
		const turns = Array.from({ length: 12 }, (_, turn): FollowScriptStep[] => [{ bash: [`echo 'bug ${turn}' >> csv.js`] }, CHECK, DONE]).flat();
		const { window, outcome } = await followed("omp", [LIST, ...turns]);
		expect(outcome).toMatchObject({ state: "failed", ending: "budget" });
		// Oh My Pi lets a stop hook go on eight times in a row, and refuses the ninth.
		expect(window.reminders()).toBe(9);
	}, 90_000);

	const SLOW: FollowScriptStep = { bash: ["echo slow >> csv.js"] };
	const SLOW_CHECK: FollowScriptStep = { bash: ["npm test"], timeout: 4 };

	test("a check moved to the background counts when its result arrives", async () => {
		const { window, outcome } = await followed("omp", [SLOW, LIST, SLOW_CHECK, DONE, DONE]);
		expect(window.lines.some(line => line.type === "tool_execution_end" && line.result?.details?.async?.state === "running")).toBe(true);
		expect(outcome).toMatchObject({ state: "passed", steps: ["changed", "checked"] });
		expect(window.reminders()).toBe(0);
	}, 60_000);

	test("and when the agent waits for it, whether it passes or fails", async () => {
		const passed = await followed("omp", [SLOW, LIST, SLOW_CHECK, { wait: true }, DONE, DONE]);
		expect(passed.outcome).toMatchObject({ state: "passed" });
		const failed = await followed("omp", [{ bash: ["echo slow bug >> csv.js"] }, LIST, SLOW_CHECK, { wait: true }, DONE, DONE]);
		expect(failed.outcome).toMatchObject({ state: "failed" });
	}, 90_000);

	test("a denied permission means it isn't sent back", async () => {
		const window = await Window.start("omp", [LIST, CHECK, DONE], { overlay: "tools:\n  approvalMode: always-ask\n" });
		await window.follow();
		window.prompt("Fix it");
		const menu = await waitFor(() => window.lines.find(line => line.method === "select" && line.approval === true), 15_000);
		window.send({ type: "extension_ui_response", id: menu.id, value: "Deny" });
		expect(await window.outcome()).toMatchObject({ state: "unconfirmed", reason: "interrupted" });
		expect(window.reminders()).toBe(0);
	}, 60_000);
});
