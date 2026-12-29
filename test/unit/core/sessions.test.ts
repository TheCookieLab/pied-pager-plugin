import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { WireFollow, WireModel, WireSession } from "../../../core/protocol";
import { readAudit } from "../../../core/prompts";
import { type CompactOutcome, type CompactPort, compactFailure, DAILY_SUMMARY_CAP, ENDED_KEEP_MS, type ModelPort, type SessionFinish, type SessionSource, SessionStore, SessionTracker, type Summarize, wireModel, wireThinking } from "../../../core/sessions";
import { ompThinkingLevels } from "../../../omp/sessions";
import { piThinkingLevels } from "../../../pi/sessions";
import type { TranscriptEntry } from "../../../core/transcript";
import { tempHome, waitFor } from "../../helpers";

const trackers: SessionTracker[] = [];
afterEach(() => {
	for (const tracker of trackers.splice(0)) tracker.dispose();
});

function source(entries: TranscriptEntry[], id = "s-1", title?: string): SessionSource {
	return { sessionId: id, agent: "omp", project: "pied-pager", title: () => title, entries: () => entries };
}

function prompt(entries: TranscriptEntry[], id: string, text: string, reply: string) {
	entries.push({ type: "message", id: `u-${id}`, timestamp: new Date().toISOString(), message: { role: "user", content: text } });
	entries.push({ type: "message", id: `a-${id}`, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: reply }] } });
}

function setup(options: { summarize?: Summarize; summariesOn?: boolean; backfill?: boolean } = {}) {
	const home = tempHome();
	const store = new SessionStore(home);
	const calls: string[] = [];
	const summarize: Summarize | undefined = options.summarize
		? async (instructions, digest, signal) => {
				calls.push(digest);
				return options.summarize!(instructions, digest, signal);
			}
		: undefined;
	const tracker = new SessionTracker({
		store,
		summarize: () => summarize,
		summariesOn: () => options.summariesOn ?? true,
		backfill: () => options.backfill ?? false,
		summaryDelayMs: 5,
		statusThrottleMs: 40,
	});
	trackers.push(tracker);
	const seen: WireSession[] = [];
	tracker.subscribe(session => seen.push(session));
	return { home, store, tracker, seen, calls };
}

describe("a followed task", () => {
	const wire = (state: WireFollow["state"], at: number, reason?: WireFollow["reason"]): WireFollow => ({ followId: "f", state, ...(reason ? { reason } : {}), steps: ["reminded"], afterAnswer: false, at: new Date(at).toISOString() });

	function long() {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Fix it", "All tests pass.");
		let now = Date.parse("2026-12-22T09:00:00Z");
		const store = new SessionStore(tempHome(), () => now);
		const tracker = new SessionTracker({ store, finishBannerSeconds: () => 30, summaryDelayMs: 5, now: () => now });
		trackers.push(tracker);
		const finishes: SessionFinish[] = [];
		tracker.subscribeFinishes(finish => finishes.push(finish));
		tracker.start(source(entries));
		return { tracker, store, finishes, wait: (seconds: number) => (now += seconds * 1000), now: () => now };
	}

	test("is one run for its banner, which never quotes the agent", async () => {
		const { tracker, finishes, wait, now } = long();
		tracker.runStart();
		tracker.setFollow(wire("following", now()));
		wait(20);
		tracker.runEnd();
		await Bun.sleep(30);
		expect(finishes).toEqual([]);
		tracker.runStart();
		wait(15);
		tracker.setFollow(wire("failed", now()));
		tracker.runEnd();
		await Bun.sleep(30);
		expect(finishes).toEqual([{ sessionId: "s-1", project: "pied-pager", said: "" }]);
	});

	test.each([["passed", undefined], ["unconfirmed", "stopped"]] as const)("%s (%s) sends none, and the next run is ordinary", async (state, reason) => {
		const { tracker, finishes, wait, now } = long();
		tracker.runStart();
		wait(60);
		tracker.setFollow(wire(state, now(), reason));
		tracker.runEnd();
		await Bun.sleep(30);
		expect(finishes).toEqual([]);
		wait(1);
		tracker.runStart();
		wait(60);
		tracker.runEnd();
		await Bun.sleep(30);
		expect(finishes).toHaveLength(1);
		expect(finishes[0]!.said).toBe("All tests pass.");
	});

	test("never resumes: closing, crashing and reopening all leave it unconfirmed", () => {
		const { tracker, store, now } = long();
		tracker.runStart();
		expect(tracker.setFollow(wire("following", now()))).toBe(true);
		// The process died here. What it saved is what the next window finds.
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Fix it", "Working.");
		const reopened = new SessionTracker({ store });
		trackers.push(reopened);
		reopened.start(source(entries));
		expect(reopened.follow()).toMatchObject({ state: "unconfirmed", reason: "window_closed", steps: ["reminded"] });

		tracker.setFollow(wire("following", now()));
		tracker.end();
		expect(store.load("s-1")?.session.follow).toMatchObject({ state: "unconfirmed", reason: "window_closed" });
	});

	test("a disk that can't be written says so", () => {
		const { tracker, store, now } = long();
		fs.rmSync(store.dir, { recursive: true, force: true });
		fs.writeFileSync(store.dir, "");
		expect(tracker.setFollow(wire("following", now()))).toBe(false);
	});

	test("a device's Stop reaches it, also between runs", () => {
		const { tracker } = long();
		const stops: boolean[] = [];
		tracker.follower = { stop: idle => stops.push(idle), forget: () => {} };
		const entries: TranscriptEntry[] = [];
		prompt(entries, "2", "Go", "Going.");
		let idle = false;
		tracker.start({ ...source(entries, "s-2"), prompts: { send: async () => {}, isIdle: () => idle, abort: () => {}, notify: () => {} } });
		tracker.stop("s-2", { deviceId: "d", deviceName: "iPhone" });
		idle = true;
		tracker.stop("s-2", { deviceId: "d", deviceName: "iPhone" });
		expect(stops).toEqual([false, true]);
	});
});

describe("finish banners", () => {
	const DELAY = 5;

	function tracked(options: { seconds?: number; prompts?: SessionSource["prompts"] } = {}) {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Ship it", "Shipped the limiter. The gate is green.");
		let now = Date.parse("2026-12-22T09:00:00Z");
		const tracker = new SessionTracker({ store: new SessionStore(tempHome()), finishBannerSeconds: () => options.seconds ?? 30, summaryDelayMs: DELAY, now: () => now });
		trackers.push(tracker);
		const finishes: SessionFinish[] = [];
		tracker.subscribeFinishes(finish => finishes.push(finish));
		tracker.start({ ...source(entries), prompts: options.prompts });
		const run = (seconds: number) => {
			tracker.runStart();
			now += seconds * 1000;
		};
		/** Long past the wait after a run settles. */
		const settle = () => Bun.sleep(DELAY * 8);
		return { tracker, finishes, run, settle };
	}

	test("a run of 30 seconds or more that settles says it finished, once", async () => {
		const { tracker, finishes, run, settle } = tracked();
		run(30);
		tracker.runEnd();
		tracker.runEnd();
		await settle();
		expect(finishes).toEqual([{ sessionId: "s-1", project: "pied-pager", said: "Shipped the limiter." }]);
	});

	test("a shorter run stays quiet, and so does every run with the setting at 0", async () => {
		const short = tracked();
		short.run(29);
		short.tracker.runEnd();
		const off = tracked({ seconds: 0 });
		off.run(600);
		off.tracker.runEnd();
		await short.settle();
		expect([...short.finishes, ...off.finishes]).toEqual([]);
	});

	test("a run that continues by itself counts from its first start", async () => {
		const { tracker, finishes, run, settle } = tracked();
		run(20);
		run(20);
		tracker.runEnd();
		await settle();
		expect(finishes).toHaveLength(1);
	});

	test("a run that ends in a question leaves the paging to the question", async () => {
		const { tracker, finishes, run, settle } = tracked();
		run(60);
		tracker.question("s-1", "r-1", true);
		tracker.runEnd();
		await settle();
		run(60);
		tracker.question("s-1", "r-1", false);
		tracker.runEnd();
		// Asked just after settling, before the banner went out.
		tracker.question("s-1", "r-2", true);
		await settle();
		expect(finishes).toEqual([]);
	});

	test("a new run right after settling, or the window closing, cancels the banner", async () => {
		const again = tracked();
		again.run(60);
		again.tracker.runEnd();
		again.run(5);
		await again.settle();
		again.tracker.runEnd();
		const closed = tracked();
		closed.run(60);
		closed.tracker.runEnd();
		closed.tracker.end();
		await again.settle();
		expect([...again.finishes, ...closed.finishes]).toEqual([]);
	});

	test("a run stopped from a device stays quiet; the next one doesn't", async () => {
		const prompts = { send: async () => {}, isIdle: () => false, abort: () => {}, notify: () => {} };
		const { tracker, finishes, run, settle } = tracked({ prompts });
		run(60);
		expect(tracker.stop("s-1", { deviceId: "phone-0001", deviceName: "iPhone" }).status).toBe("stopped");
		tracker.runEnd();
		await settle();
		expect(finishes).toEqual([]);

		// A queued follow-up can start before the stopped run settles, and is timed on its own.
		run(60);
		tracker.stop("s-1", { deviceId: "phone-0001", deviceName: "iPhone" });
		run(10);
		tracker.runEnd();
		await settle();
		expect(finishes).toEqual([]);
		run(60);
		tracker.runEnd();
		await settle();
		expect(finishes).toHaveLength(1);
	});
});

describe("session tracker", () => {
	test("is listed once it took a prompt, and follows the run", async () => {
		const entries: TranscriptEntry[] = [];
		const { tracker, seen } = setup({ summarize: async () => "Added the limiter. Next it runs the gate." });
		tracker.start(source(entries));
		expect(tracker.sessions()).toEqual([]);
		expect(seen).toEqual([]);

		entries.push({ type: "message", id: "u-1", timestamp: new Date().toISOString(), message: { role: "user", content: "Add a rate limiter\nwith tests" } });
		tracker.runStart();
		expect(tracker.sessions()[0]).toMatchObject({ state: "working", status: "thinking", title: "Add a rate limiter", turns: 1, canPrompt: false, queued: 0 });

		tracker.tool("bash", { command: "bun test" });
		expect(tracker.sessions()[0]!.status).toBe("running tests");
		// Status words are held back to one update every so often; the latest one still goes out.
		const before = seen.length;
		tracker.tool("edit", { path: "a.ts" });
		tracker.tool("read", { path: "a.ts" });
		expect(seen.length).toBeLessThanOrEqual(before + 1);
		await waitFor(() => seen.at(-1)?.status === "reading code");

		entries.push({ type: "message", id: "a-1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
		tracker.runEnd();
		expect(seen.at(-1)).toMatchObject({ state: "resting", status: "" });
		await waitFor(() => seen.at(-1)?.summary === "Added the limiter. Next it runs the gate.");
	});

	test("a session started with a skill gets its turns, title and summary", async () => {
		const entries: TranscriptEntry[] = [];
		const { tracker, store, seen } = setup({ summarize: async () => "Checked the receipts. Next it needs the missing two." });
		tracker.start(source(entries));
		tracker.runStart();
		entries.push({ type: "custom_message", id: "k-1", timestamp: new Date().toISOString(), customType: "skill-prompt", attribution: "user", content: "The skill's text", details: { name: "receipts", prompt: "/skill:receipts just gmail" } });
		entries.push({ type: "message", id: "a-1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Two are missing." }] } });
		tracker.runEnd();
		await waitFor(() => seen.at(-1)?.summary === "Checked the receipts. Next it needs the missing two.");
		expect(seen.at(-1)).toMatchObject({ state: "resting", title: "/skill:receipts just gmail", turns: 1 });
		expect(tracker.turns("s-1")?.turns[0]).toMatchObject({ prompt: "/skill:receipts just gmail", reply: "Two are missing." });
		expect(store.load("s-1")?.turns).toHaveLength(1);
	});

	test("a title leaves out the icons only a terminal font can draw", () => {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Hi", "Hello");
		const { tracker } = setup();
		tracker.start(source(entries, "s-1", "\u{F02AB} GMAIL: Check 📬 receipts"));
		expect(tracker.sessions()[0]!.title).toBe("GMAIL: Check 📬 receipts");
		tracker.start(source(entries, "s-2", "\u{F02AB}"));
		expect(tracker.sessions()[0]!.title).toBe("Hi");
	});

	test("a question makes it wait; closing it goes back to work", () => {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Hi", "Hello");
		const { tracker } = setup();
		tracker.start(source(entries));
		tracker.runStart();
		tracker.question("s-1", "r-1", true);
		expect(tracker.sessions()[0]!.state).toBe("waiting");
		tracker.question("other-session", "r-2", false);
		tracker.question("s-1", "r-1", false);
		expect(tracker.sessions()[0]).toMatchObject({ state: "working", status: "thinking" });
	});

	test("a title drops the closing tag its titling model left on the end", () => {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Hi", "Hello");
		const { tracker } = setup();
		tracker.start(source(entries, "s-1", "\u{F02AB} GMAIL: Run reconciliation with fallback</title"));
		expect(tracker.sessions()[0]!.title).toBe("GMAIL: Run reconciliation with fallback");
		tracker.start(source(entries, "s-2", "Fix the <title> tag </title>"));
		expect(tracker.sessions()[0]!.title).toBe("Fix the <title> tag");
		tracker.start(source(entries, "s-3", "</title"));
		expect(tracker.sessions()[0]!.title).toBe("Hi");
	});

	test("a fresh session's first run picks up its title before it settles", () => {
		// OMP and Pi start the run before saving its prompt, so the first look finds only the project.
		const entries: TranscriptEntry[] = [];
		const { tracker, seen } = setup();
		tracker.start(source(entries));
		tracker.runStart();
		expect(tracker.sessions()[0]!.title).toBe("pied-pager");

		entries.push({ type: "message", id: "u-1", timestamp: new Date().toISOString(), message: { role: "user", content: "Plan the CI promotion" } });
		tracker.question("s-1", "r-1", true);
		expect(seen.at(-1)).toMatchObject({ state: "waiting", title: "Plan the CI promotion" });

		// Once the prompt has been read, tools don't keep re-reading the transcript for a title.
		entries[0] = { ...entries[0]!, message: { role: "user", content: "Something else" } };
		tracker.tool("bash", { command: "ls" });
		expect(tracker.sessions()[0]!.title).toBe("Plan the CI promotion");
	});

	test("a tool in a fresh session's first run fills in its title", () => {
		const entries: TranscriptEntry[] = [];
		const { tracker } = setup();
		tracker.start(source(entries));
		tracker.runStart();
		entries.push({ type: "message", id: "u-1", timestamp: new Date().toISOString(), message: { role: "user", content: "Fix the login bug" } });
		tracker.tool("read", { path: "a.ts" });
		expect(tracker.sessions()[0]!.title).toBe("Fix the login bug");
	});

	test("a follow-up prompt cancels the pending summary, and one key is never summarised twice", async () => {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "One", "First reply.");
		const { tracker, calls, seen } = setup({ summarize: async () => "Summary." });
		tracker.start(source(entries));
		tracker.runEnd();
		tracker.runStart();
		await Bun.sleep(30);
		expect(calls).toHaveLength(0);
		tracker.runEnd();
		await waitFor(() => calls.length === 1);
		await waitFor(() => seen.at(-1)?.summary === "Summary.");
		tracker.runStart();
		tracker.runEnd();
		await Bun.sleep(30);
		expect(calls).toHaveLength(1);
	});

	test("without a model, or with summaries off, the agent's own words stand in", async () => {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "One", "Shipped the fix. Then more words here.");
		const off = setup({ summarize: async () => "never", summariesOn: false });
		off.tracker.start(source(entries));
		off.tracker.runEnd();
		await waitFor(() => off.seen.at(-1)?.summary === "Shipped the fix.");
		expect(off.calls).toEqual([]);

		const failing = setup({ summarize: async () => { throw new Error("rate limited"); } });
		failing.tracker.start(source(entries, "s-2"));
		failing.tracker.runEnd();
		await waitFor(() => failing.seen.at(-1)?.summary === "Shipped the fix.");
	});

	test("ending keeps the session on disk, and resuming picks up its summary", async () => {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Tidy the docs", "Trimmed the README.");
		const { tracker, store, seen, home } = setup({ summarize: async () => "Trimmed the README and moved old notes." });
		tracker.start(source(entries, "s-1", "Docs tidy"));
		tracker.runEnd();
		await waitFor(() => seen.at(-1)?.summary.startsWith("Trimmed the README and"));
		tracker.end();
		expect(seen.at(-1)).toMatchObject({ state: "ended", title: "Docs tidy" });
		expect(store.ended().map(session => session.sessionId)).toEqual(["s-1"]);
		expect(store.load("s-1")?.turns?.[0]).toMatchObject({ prompt: "Tidy the docs", reply: "Trimmed the README." });
		const mode = fs.statSync(path.join(home, "sessions", "s-1.json")).mode & 0o777;
		expect(mode).toBe(0o600);

		const again = setup({ summarize: async () => "fresh" });
		const resumed = new SessionTracker({ store, summarize: () => undefined });
		trackers.push(resumed);
		resumed.start(source(entries, "s-1", "Docs tidy"));
		expect(resumed.sessions()[0]).toMatchObject({ state: "resting", summary: "Trimmed the README and moved old notes." });
		expect(again.calls).toEqual([]);
	});

	test("moving to another session ends the old one with its own turns, not the new one's", () => {
		// One session manager, as in OMP and Pi: by the time the switch event arrives, it reads the new session.
		let current = "s-old";
		const branches: Record<string, TranscriptEntry[]> = { "s-old": [], "s-new": [] };
		prompt(branches["s-old"]!, "1", "Old work", "Did the old work.");
		prompt(branches["s-new"]!, "2", "New work", "Did the new work.");
		const sourceFor = (id: string): SessionSource => ({
			sessionId: id, agent: "omp", project: "pied-pager", title: () => undefined,
			entries: () => branches[current]!, isCurrent: () => current === id,
		});
		const { tracker, store, seen } = setup();
		tracker.start(sourceFor("s-old"));
		tracker.runEnd();
		current = "s-new";
		tracker.start(sourceFor("s-new"));
		expect(seen.find(session => session.sessionId === "s-old" && session.state === "ended")).toMatchObject({ title: "Old work" });
		expect(store.load("s-old")?.turns?.map(turn => turn.prompt)).toEqual(["Old work"]);

		// Cleared to an empty session: the old one still ends.
		const { tracker: second, seen: seenSecond } = setup();
		current = "s-old";
		second.start(sourceFor("s-old"));
		current = "s-empty";
		branches["s-empty"] = [];
		second.start(sourceFor("s-empty"));
		expect(seenSecond.at(-1)).toMatchObject({ sessionId: "s-old", state: "ended" });
	});

	test("moving to another branch of the same session lists that branch", () => {
		const two: TranscriptEntry[] = [];
		prompt(two, "1", "First", "One.");
		prompt(two, "2", "Second", "Two.");
		const one = two.slice(0, 2);
		const { tracker, seen } = setup();
		tracker.start(source(two));
		expect(tracker.sessions()[0]?.turns).toBe(2);
		const before = seen.length;
		tracker.start(source(one));
		expect(tracker.sessions()[0]?.turns).toBe(1);
		expect(tracker.turns("s-1")?.turns).toHaveLength(1);
		expect(seen.length).toBeGreaterThan(before);
	});

	test("going back to a summarised branch drops the summary still being written for the other", async () => {
		const a: TranscriptEntry[] = [];
		prompt(a, "1", "First", "One.");
		const b = [...a];
		prompt(b, "2", "Second", "Two.");
		let release: (() => void) | undefined;
		const { tracker, seen, store } = setup({
			summarize: async (_instructions, digest) => {
				if (!digest.includes("Second")) return "Summary of A.";
				await new Promise<void>(resolve => (release = resolve));
				return "Summary of B.";
			},
		});
		tracker.start(source(a));
		tracker.runEnd();
		await waitFor(() => tracker.sessions()[0]?.summary === "Summary of A.");
		tracker.start(source(b));
		await waitFor(() => release !== undefined);
		tracker.start(source(a));
		release!();
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(tracker.sessions()[0]).toMatchObject({ summary: "Summary of A.", turns: 1 });
		expect(seen.at(-1)?.summary).toBe("Summary of A.");
		expect(store.load("s-1")?.turns).toHaveLength(1);
	});

	test("the first run is on disk before it finishes, so a crash leaves it to end", () => {
		const entries: TranscriptEntry[] = [];
		const { tracker, store } = setup();
		tracker.start(source(entries));
		expect(store.load("s-1")).toBeUndefined();
		entries.push({ type: "message", id: "u-1", timestamp: new Date().toISOString(), message: { role: "user", content: "Fix the flaky test" } });
		tracker.runStart();
		expect(store.load("s-1")?.session).toMatchObject({ state: "working", title: "Fix the flaky test" });
		expect(store.unfinished().map(session => session.sessionId)).toEqual(["s-1"]);
	});

	test("a window with no prompts leaves nothing behind", () => {
		const { tracker, store, seen } = setup();
		tracker.start(source([]));
		tracker.end();
		expect(seen).toEqual([]);
		expect(store.ended()).toEqual([]);
	});

	test("a resumed session with history but no summary gets one when a device is paired", async () => {
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Old work", "It was done.");
		const { tracker, calls } = setup({ summarize: async () => "Back-filled.", backfill: true });
		tracker.start(source(entries));
		await waitFor(() => calls.length === 1);
	});
});

describe("session store", () => {
	test("forgets ended sessions after 30 days", () => {
		const home = tempHome();
		let now = Date.parse("2026-12-15T10:00:00Z");
		const store = new SessionStore(home, () => now);
		const session: WireSession = {
			sessionId: "old", agent: "pi", title: "Old", project: "p", state: "ended", status: "", stateSince: new Date(now).toISOString(),
			summary: "", lastActivityAt: new Date(now).toISOString(), turns: 1, canPrompt: false, queued: 0,
		};
		store.save({ session });
		expect(store.ended()).toHaveLength(1);
		now += ENDED_KEEP_MS + 1000;
		expect(store.ended()).toHaveLength(0);
		expect(store.load("old")).toBeUndefined();
	});

	test("spends at most the daily cap of summary calls", () => {
		const store = new SessionStore(tempHome(), () => Date.parse("2026-12-15T10:00:00Z"));
		let spent = 0;
		while (store.takeSummaryBudget() && spent < DAILY_SUMMARY_CAP + 5) spent++;
		expect(spent).toBe(DAILY_SUMMARY_CAP);
	});

	test("windows summarising at once share the cap", async () => {
		const home = tempHome();
		const module = path.resolve(import.meta.dir, "../../../core/sessions.ts");
		const script = `const { SessionStore } = await import(${JSON.stringify(module)});
const store = new SessionStore(${JSON.stringify(home)});
let taken = 0;
for (let i = 0; i < 100; i++) if (store.takeSummaryBudget()) taken++;
console.log(taken);`;
		const runs = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe" }));
		const taken = await Promise.all(runs.map(async run => Number((await new Response(run.stdout).text()).trim())));
		expect(taken.reduce((a, b) => a + b, 0)).toBe(DAILY_SUMMARY_CAP);
	});
});

describe("a session's model", () => {
	const sonnet: WireModel = { provider: "anthropic", id: "claude-sonnet", name: "Sonnet" };
	const opus: WireModel = { provider: "anthropic", id: "claude-opus", name: "Opus" };
	const gpt: WireModel = { provider: "openai", id: "gpt", name: "GPT" };
	const local: WireModel = { provider: "ollama", id: "qwen", name: "Qwen" };

	/** An agent with four models, signed in to all but OpenAI. */
	function agent() {
		const desk = {
			model: sonnet as WireModel | undefined,
			thinking: "high",
			levels: ["off", "low", "medium", "high"],
			listed: [local, sonnet, opus],
			calls: [] as string[],
			notes: [] as string[],
			breaks: false,
		};
		const models: ModelPort = {
			current: () => ({ model: desk.model, thinking: desk.thinking }),
			thinkingLevels: () => desk.levels,
			available: () => desk.listed,
			setModel: async (provider, id) => {
				desk.calls.push(`${provider}/${id}`);
				if (desk.breaks) throw new Error("the agent broke");
				const model = [sonnet, opus, gpt, local].find(candidate => candidate.provider === provider && candidate.id === id);
				if (!model) return "unknown_model";
				if (model === gpt) return "no_auth";
				desk.model = model;
				return "switched";
			},
			// As an agent does: a level the model lacks lands on the nearest it has.
			setThinking: level => {
				desk.thinking = desk.levels.includes(level) ? level : desk.levels.at(-1)!;
			},
		};
		return { desk, models };
	}

	function window(options: { models?: boolean } = {}) {
		const home = tempHome();
		const { desk, models } = agent();
		const tracker = new SessionTracker({ store: new SessionStore(home), auditHome: home, summaryDelayMs: 5 });
		trackers.push(tracker);
		const seen: WireSession[] = [];
		tracker.subscribe(session => seen.push(session));
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Fix it", "Done.");
		const prompts = { send: async () => {}, isIdle: () => true, abort: () => {}, notify: (text: string) => void desk.notes.push(text) };
		tracker.start({ ...source(entries), prompts, ...(options.models === false ? {} : { models }) });
		return { home, tracker, seen, desk };
	}

	const phone = { deviceId: "d-1", deviceName: "iPhone" };

	test("is on the session, and a change at the desk reaches devices once", () => {
		const { tracker, seen, desk } = window();
		expect(seen.at(-1)).toMatchObject({ model: sonnet, thinking: "high" });
		const before = seen.length;
		tracker.modelChanged();
		expect(seen).toHaveLength(before);
		desk.model = opus;
		desk.thinking = "low";
		tracker.modelChanged();
		expect(seen).toHaveLength(before + 1);
		expect(seen.at(-1)).toMatchObject({ model: opus, thinking: "low" });
	});

	test("a run that starts or settles notices a change nobody announced", () => {
		const { tracker, seen, desk } = window();
		desk.model = opus;
		tracker.runStart();
		expect(seen.at(-1)).toMatchObject({ state: "working", model: opus });
		desk.thinking = "off";
		tracker.runEnd();
		expect(seen.at(-1)).toMatchObject({ state: "resting", thinking: "off" });
	});

	test("an ended session keeps what it last ran on", () => {
		const { tracker, seen } = window();
		tracker.end();
		expect(seen.at(-1)).toMatchObject({ state: "ended", model: sonnet, thinking: "high" });
		expect(tracker.models("s-1")).toBeUndefined();
	});

	test("a window that can't say leaves both off its session, and refuses a change", async () => {
		const { tracker, seen } = window({ models: false });
		expect(seen.at(-1)).not.toHaveProperty("model");
		expect(seen.at(-1)).not.toHaveProperty("thinking");
		expect(tracker.models("s-1")).toBeUndefined();
		expect(await tracker.setModel("s-1", { provider: "anthropic", modelId: "claude-opus", thinking: "", ...phone })).toEqual({ status: "rejected", sessionId: "s-1", reason: "not_supported" });
	});

	test("lists the model it runs on first, then its provider's, then the rest, each once", () => {
		const { tracker, desk } = window();
		expect(tracker.models("s-1")).toEqual({ sessionId: "s-1", current: sonnet, thinking: "high", thinkingLevels: ["off", "low", "medium", "high"], models: [sonnet, opus, local] });
		expect(tracker.models("another")).toBeUndefined();
		// A model the user signed out of since is still the one it runs on.
		desk.model = gpt;
		expect(tracker.models("s-1")?.models).toEqual([gpt, local, sonnet, opus]);
		desk.listed = Array.from({ length: 300 }, (_, index) => ({ provider: "ollama", id: `m-${index}`, name: `M ${index}` }));
		expect(tracker.models("s-1")?.models).toHaveLength(200);
	});

	test("a device's switch takes effect at once, during a run too, and the terminal hears who did it", async () => {
		const { home, tracker, seen, desk } = window();
		tracker.runStart();
		const receipt = await tracker.setModel("s-1", { provider: "anthropic", modelId: "claude-opus", thinking: "", ...phone });
		expect(receipt).toMatchObject({ status: "switched", sessionId: "s-1", model: opus, thinking: "high" });
		expect(desk.model).toEqual(opus);
		expect(seen.at(-1)).toMatchObject({ state: "working", model: opus, thinking: "high" });
		expect(desk.notes).toEqual(["📟 iPhone switched the model to Opus."]);
		expect(readAudit(home, 5)[0]).toMatchObject({ kind: "model", device: "iPhone", sessionId: "s-1", outcome: "switched", model: "anthropic/claude-opus" });
	});

	test("the thinking level alone leaves the model alone, and lands where the agent put it", async () => {
		const { home, tracker, desk } = window();
		expect(await tracker.setModel("s-1", { provider: "", modelId: "", thinking: "low", ...phone })).toMatchObject({ status: "switched", model: sonnet, thinking: "low" });
		expect(desk.calls).toEqual([]);
		expect(desk.notes).toEqual(["📟 iPhone set thinking to low."]);
		expect(readAudit(home, 5)[0]).toMatchObject({ kind: "model", outcome: "switched", thinking: "low" });
		expect(readAudit(home, 5)[0]).not.toHaveProperty("model");
		// `max` isn't one of this model's: the receipt says what it got instead.
		expect(await tracker.setModel("s-1", { provider: "", modelId: "", thinking: "max", ...phone })).toMatchObject({ status: "switched", thinking: "high" });
		// Both at once is one line at the desk.
		await tracker.setModel("s-1", { provider: "anthropic", modelId: "claude-opus", thinking: "medium", ...phone });
		expect(desk.notes.at(-1)).toBe("📟 iPhone switched the model to Opus, thinking medium.");
	});

	test.each([
		["a model the agent doesn't have", "anthropic", "claude-nope", "unknown_model"],
		["a model the user isn't signed in to", "openai", "gpt", "no_auth"],
	] as const)("%s changes nothing", async (_name, provider, modelId, reason) => {
		const { home, tracker, seen, desk } = window();
		const before = seen.length;
		expect(await tracker.setModel("s-1", { provider, modelId, thinking: "low", ...phone })).toEqual({ status: "rejected", sessionId: "s-1", reason });
		expect(desk).toMatchObject({ model: sonnet, thinking: "high", notes: [] });
		expect(seen).toHaveLength(before);
		expect(readAudit(home, 5)[0]).toMatchObject({ kind: "model", outcome: reason, model: `${provider}/${modelId}`, thinking: "low" });
	});

	test("an agent that breaks while switching says failed; a session that ended says so", async () => {
		const { tracker, desk } = window();
		desk.breaks = true;
		expect(await tracker.setModel("s-1", { provider: "anthropic", modelId: "claude-opus", thinking: "", ...phone })).toEqual({ status: "rejected", sessionId: "s-1", reason: "failed" });
		expect(await tracker.setModel("another", { provider: "anthropic", modelId: "claude-opus", thinking: "", ...phone })).toMatchObject({ reason: "session_ended" });
		tracker.end();
		expect(await tracker.setModel("s-1", { provider: "anthropic", modelId: "claude-opus", thinking: "", ...phone })).toMatchObject({ reason: "session_ended" });
	});

	test("only a provider, an id and a name leave the computer, and only levels a device knows", () => {
		expect(wireModel({ provider: "anthropic", id: "claude-opus", name: "Opus\u001b[31m 4", cost: { input: 3 }, baseUrl: "https://example.invalid" } as never)).toEqual({ provider: "anthropic", id: "claude-opus", name: "Opus [31m 4" });
		expect(wireModel({ provider: "anthropic", id: "claude-opus" })).toEqual({ provider: "anthropic", id: "claude-opus", name: "claude-opus" });
		expect(wireModel({ provider: "", id: "x" })).toBeUndefined();
		expect(wireModel(undefined)).toBeUndefined();
		expect(wireThinking("xhigh")).toBe("xhigh");
		expect(wireThinking("inherit")).toBe("");
		expect(wireThinking(undefined)).toBe("");
	});

	test("Pi offers the levels its own picker would", () => {
		expect(piThinkingLevels(undefined)).toEqual([]);
		expect(piThinkingLevels({ reasoning: false })).toEqual(["off"]);
		expect(piThinkingLevels({ reasoning: true })).toEqual(["off", "minimal", "low", "medium", "high"]);
		expect(piThinkingLevels({ reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: null } })).toEqual(["low", "medium", "high", "xhigh"]);
	});

	test("Oh My Pi offers its model's efforts, and off where the model can stop thinking", () => {
		expect(ompThinkingLevels(undefined)).toEqual([]);
		expect(ompThinkingLevels({ reasoning: false })).toEqual(["off"]);
		expect(ompThinkingLevels({ reasoning: true, thinking: { efforts: ["low", "medium", "high"] } })).toEqual(["off", "low", "medium", "high"]);
		expect(ompThinkingLevels({ reasoning: true, thinking: { efforts: ["low", "high"], requiresEffort: true } })).toEqual(["low", "high"]);
		expect(ompThinkingLevels({ reasoning: true, thinking: { efforts: ["low", "high"], requiresEffort: true, suppressWhenOff: true } })).toEqual(["off", "low", "high"]);
	});
});

describe("compacting a session", () => {
	const phone = { deviceId: "d-1", deviceName: "iPhone" };

	/** An agent whose compaction ends when the test says, or when it is stopped. */
	function window(options: { port?: boolean; models?: boolean } = {}) {
		const home = tempHome();
		const tracker = new SessionTracker({ store: new SessionStore(home), auditHome: home, summaryDelayMs: 5 });
		trackers.push(tracker);
		const seen: WireSession[] = [];
		tracker.subscribe(session => seen.push(session));
		const entries: TranscriptEntry[] = [];
		prompt(entries, "1", "Fix it", "Done.");
		const desk = { idle: true, notes: [] as string[], sent: [] as string[], calls: 0, percent: 62.4 as number | undefined, finish: (_: CompactOutcome) => {}, refuses: undefined as string | undefined, runs: false };
		const prompts = {
			send: async (text: string) => {
				if (desk.refuses) throw new Error(desk.refuses);
				desk.sent.push(text);
				tracker.runStart();
				// A real agent answers a prompt that starts a run only when the run ends.
				if (desk.runs) await new Promise(() => {});
			},
			isIdle: () => desk.idle,
			abort: () => {},
			notify: (text: string) => void desk.notes.push(text),
		};
		const compaction: CompactPort = {
			compact: signal => {
				desk.calls += 1;
				return new Promise<CompactOutcome>(resolve => {
					desk.finish = resolve;
					signal.addEventListener("abort", () => resolve("cancelled"));
				});
			},
			percent: () => desk.percent,
		};
		const models: ModelPort = { current: () => ({ model: undefined, thinking: "" }), thinkingLevels: () => [], available: () => [], setModel: async () => "switched", setThinking: () => {} };
		tracker.start({ ...source(entries), prompts, ...(options.models === false ? {} : { models }), ...(options.port === false ? {} : { compaction }) });
		const outcomes = () => readAudit(home, 10).filter(entry => entry.kind === "compact").map(entry => entry.outcome);
		return { home, tracker, seen, desk, entries, outcomes };
	}

	const send = (tracker: SessionTracker, text: string, key: string) => tracker.prompt("s-1", { text, deliverAs: "followUp", idempotencyKey: key, ...phone });

	test("a resting session reads compacting until the agent is done, then rests since when it did", async () => {
		const { tracker, seen, desk, outcomes } = window();
		const before = seen.at(-1)!;
		expect(before.state).toBe("resting");
		const receipt = await tracker.compact("s-1", phone);
		expect(receipt).toMatchObject({ status: "compacting", sessionId: "s-1" });
		expect(seen.at(-1)).toMatchObject({ state: "working", status: "compacting" });
		expect(seen.at(-1)).not.toHaveProperty("compaction");
		expect(desk.notes).toEqual(["📟 iPhone is compacting this session."]);
		expect(outcomes()).toEqual([]);
		desk.finish("compacted");
		await waitFor(() => seen.at(-1)?.state === "resting");
		expect(seen.at(-1)).toMatchObject({ status: "", stateSince: before.stateSince, turns: before.turns, compaction: { outcome: "compacted" } });
		expect(Date.parse(seen.at(-1)!.compaction!.at)).toBeGreaterThanOrEqual(Date.parse((receipt as { at: string }).at));
		expect(outcomes()).toEqual(["compacted"]);
	});

	test("is refused with busy while it works, waits on a question, or already compacts", async () => {
		const { tracker, seen, desk, outcomes } = window();
		tracker.runStart();
		expect(await tracker.compact("s-1", phone)).toEqual({ status: "rejected", sessionId: "s-1", reason: "busy" });
		tracker.question("s-1", "r-1", true);
		expect(await tracker.compact("s-1", phone)).toMatchObject({ reason: "busy" });
		tracker.question("s-1", "r-1", false);
		tracker.runEnd();
		// Resting on the list, yet the agent says it is in the middle of something.
		desk.idle = false;
		expect(await tracker.compact("s-1", phone)).toMatchObject({ reason: "busy" });
		desk.idle = true;
		expect(desk.calls).toBe(0);
		expect(await tracker.compact("s-1", phone)).toMatchObject({ status: "compacting" });
		expect(await tracker.compact("s-1", phone)).toMatchObject({ reason: "busy" });
		expect(desk.calls).toBe(1);
		expect(seen.at(-1)).toMatchObject({ state: "working", status: "compacting" });
		expect(outcomes()).toEqual(["busy", "busy", "busy", "busy"]);
	});

	test.each([
		["nothing", "nothing_to_compact"],
		["failed", "failed"],
	] as const)("an agent that says %s at once is a refusal, and devices see no change", async (outcome, reason) => {
		const { tracker, seen, desk, outcomes } = window();
		const before = seen.length;
		const asked = tracker.compact("s-1", phone);
		desk.finish(outcome);
		expect(await asked).toEqual({ status: "rejected", sessionId: "s-1", reason });
		expect(seen).toHaveLength(before);
		expect(desk.notes).toEqual([]);
		expect(outcomes()).toEqual([reason]);
		// And it can be asked again.
		expect(await tracker.compact("s-1", phone)).toMatchObject({ status: "compacting" });
	});

	test("one that fails later says so on the session", async () => {
		const { tracker, seen, desk, outcomes } = window();
		await tracker.compact("s-1", phone);
		desk.finish("failed");
		await waitFor(() => seen.at(-1)?.state === "resting");
		expect(seen.at(-1)).toMatchObject({ compaction: { outcome: "failed" } });
		expect(outcomes()).toEqual(["failed"]);
	});

	test("Stop from a device cancels it, and says so at the desk", async () => {
		const { home, tracker, seen, desk, outcomes } = window();
		await tracker.compact("s-1", phone);
		expect(tracker.stop("s-1", phone)).toMatchObject({ status: "stopped" });
		await waitFor(() => seen.at(-1)?.state === "resting");
		expect(seen.at(-1)).toMatchObject({ status: "", compaction: { outcome: "cancelled" } });
		expect(desk.notes).toEqual(["📟 iPhone is compacting this session.", "📟 iPhone stopped the compaction."]);
		expect(outcomes()).toEqual(["cancelled"]);
		expect(readAudit(home, 10).some(entry => entry.kind === "stop" && entry.outcome === "stopped")).toBe(true);
	});

	test("prompts sent meanwhile wait their turn, then go to the agent in order", async () => {
		const { tracker, seen, desk } = window();
		await tracker.compact("s-1", phone);
		expect(await send(tracker, "First", "k-1")).toMatchObject({ status: "queued" });
		expect(await send(tracker, "Second", "k-2")).toMatchObject({ status: "queued" });
		// The same prompt again is the same prompt.
		expect(await send(tracker, "First", "k-1")).toMatchObject({ status: "queued" });
		expect(seen.at(-1)).toMatchObject({ status: "compacting", queued: 2 });
		expect(desk.sent).toEqual([]);
		desk.finish("compacted");
		await waitFor(() => desk.sent.length === 2);
		expect(desk.sent).toEqual(["First", "Second"]);
		expect(seen.at(-1)).toMatchObject({ state: "working", compaction: { outcome: "compacted" } });
		expect(seen.at(-1)?.status).not.toBe("compacting");
	});

	test("a prompt that arrives while the waiting ones are handed over goes behind them", async () => {
		const { tracker, desk } = window();
		desk.runs = true;
		await tracker.compact("s-1", phone);
		await send(tracker, "First", "k-1");
		await send(tracker, "Second", "k-2");
		desk.finish("compacted");
		// The agent has the first and is slow to say so; the second hasn't reached it yet.
		await waitFor(() => desk.sent.length === 1);
		expect(await send(tracker, "Third", "k-3")).toMatchObject({ status: "queued" });
		expect(desk.notes.at(-1)).toBe("📟 Prompt from iPhone (after the ones before it): Third");
		await waitFor(() => desk.sent.length === 3, 3000);
		expect(desk.sent).toEqual(["First", "Second", "Third"]);
		// Once the line is empty, the next prompt goes straight to the agent again.
		await Bun.sleep(600);
		desk.runs = false;
		await send(tracker, "Fourth", "k-4");
		expect(desk.sent).toEqual(["First", "Second", "Third", "Fourth"]);
	});

	test("a waiting prompt the agent then refuses is dropped, and the session rests", async () => {
		const { home, tracker, seen, desk } = window();
		await tracker.compact("s-1", phone);
		await send(tracker, "First", "k-1");
		desk.refuses = "no";
		desk.finish("compacted");
		await waitFor(() => seen.at(-1)?.state === "resting");
		expect(seen.at(-1)).toMatchObject({ queued: 0, status: "" });
		expect(readAudit(home, 10).some(entry => entry.kind === "prompt" && entry.outcome === "dropped")).toBe(true);
	});

	test("the list of models says how full the context is, only where the window can compact", () => {
		const { tracker, desk } = window();
		expect(tracker.models("s-1")?.context).toEqual({ percent: 62 });
		desk.percent = 140;
		expect(tracker.models("s-1")?.context).toEqual({ percent: 100 });
		// Right after a compaction an agent can't say.
		desk.percent = undefined;
		expect(tracker.models("s-1")?.context).toEqual({});
		expect(window({ port: false }).tracker.models("s-1")).not.toHaveProperty("context");
	});

	test("a window that can't compact, or a session that ended, refuses", async () => {
		const without = window({ port: false });
		expect(await without.tracker.compact("s-1", phone)).toEqual({ status: "rejected", sessionId: "s-1", reason: "not_supported" });
		const { tracker, seen, desk } = window();
		expect(await tracker.compact("another", phone)).toMatchObject({ reason: "session_ended" });
		await tracker.compact("s-1", phone);
		// The window closes mid-compaction: the session ends as it stood, and a late answer changes nothing.
		tracker.end();
		expect(seen.at(-1)).toMatchObject({ state: "ended" });
		const after = seen.length;
		desk.finish("compacted");
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(seen).toHaveLength(after);
		expect(seen.at(-1)).not.toHaveProperty("compaction");
		expect(await tracker.compact("s-1", phone)).toMatchObject({ reason: "session_ended" });
	});

	test("an agent's own words for why it didn't become an outcome", () => {
		expect(compactFailure(new Error("Nothing to compact (session too small)"), false)).toBe("nothing");
		expect(compactFailure(new Error("Already compacted"), false)).toBe("nothing");
		expect(compactFailure(new Error("Compaction cancelled"), false)).toBe("cancelled");
		expect(compactFailure(new Error("Request was aborted"), false)).toBe("cancelled");
		expect(compactFailure(new Error("401 unauthorized"), true)).toBe("cancelled");
		expect(compactFailure(new Error("401 unauthorized"), false)).toBe("failed");
		expect(compactFailure("odd", false)).toBe("failed");
	});
});
