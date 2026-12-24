import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type CheckResult, type CheckRun, checkOf, commandProblem, failurePrint, Ledger, type Look, MAX_CONTINUATIONS, type PlannedOutcome, standing } from "../../../core/delivery";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pied-pager-delivery-")));
fs.mkdirSync(path.join(dir, "sub dir"));
fs.symlinkSync(dir, path.join(dir, "link"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("a command that can prove something", () => {
	test.each([
		"npm test",
		"npm run build && npm test",
		"cargo test --lib 2>&1",
		"FAIL=1 make check > out.txt",
		"node -e 'process.exit(a || b ? 0 : 1); // | ;'",
		'python -c "\nimport csv\nassert csv"',
		'test "$(gh pr view --json state -q .state)" = MERGED',
		"gh pr checks --required --interval 30 --watch 2>&1",
		"! grep -q TODO csv.js",
		"cd app && ./gradlew check &> log",
	])("%s", command => expect(commandProblem(command)).toBeUndefined());

	test.each([
		["", "empty"],
		["npm test | tail -5", "hide a failure"],
		["npm test || true", "hide a failure"],
		["npm test; echo done", "hide a failure"],
		["npm test &", "hide a failure"],
		["npm test\ntrue", "hide a failure"],
		["echo 'all good'", "whether or not"],
		["true", "whether or not"],
		["cd app && ls && git status", "whether or not"],
		["node -e 'oops", "never closed"],
		["x".repeat(3000), "too long"],
		["gh pr checks 12", "names a pull request"],
		["gh pr checks --watch other-branch", "names a pull request"],
		["npm test && gh pr checks -R me/other", "names a pull request"],
		['test "$(gh pr view 12 --json state -q .state)" = MERGED', "names a pull request"],
		["gh run watch 991 --exit-status", "older commit"],
	])("not %p", (command, why) => expect(commandProblem(command)).toContain(why));
});

test("the same command in the same folder is the same check, however the folder is reached", () => {
	const plain = checkOf("npm test", dir);
	for (const command of [" npm test ", "npm test 2>&1", "cd . && npm test", "cd link && npm test", `cd ${dir} && npm test 2>&1`, "cd 'sub dir/..' && npm test", 'cd "sub dir/.." && npm test']) expect(checkOf(command, dir)).toEqual(plain);
	for (const command of ["npm test | tail", "npm test -- csv", "npm t", "cd 'sub dir' && npm test", "cd $HOME && npm test"]) expect(checkOf(command, dir)).not.toEqual(plain);
	expect(checkOf("cd nowhere && npm test", dir)).toBeUndefined();
});

test("a failure is known again by its output, apart from times, colours and addresses", () => {
	const one = failurePrint("\x1b[31m2 failed\x1b[0m in 1.32s at 0x7f3a, 2026-12-24T10:00:00Z");
	expect(failurePrint("2 failed in 40 ms at 0x11, 2026-12-25T11:30:09Z")).toBe(one);
	expect(failurePrint("1 failed in 1.32s at 0x7f3a, 2026-12-24T10:00:00Z")).not.toBe(one);
	expect(failurePrint("  ")).toBeUndefined();
});

describe("what a result says about the work as it is", () => {
	const pass: CheckRun = { before: "a", after: "a", reading: "passed" };
	test("only while every look at the files agrees", () => {
		expect(standing(pass, { files: "a" })).toEqual({ state: "passed" });
		expect(standing({ ...pass, reading: "failed" }, { files: "a" })).toEqual({ state: "failed" });
		const open = (reason: string) => ({ state: "open", reason }) as never;
		expect(standing(undefined, { files: "a" })).toEqual(open("not_run"));
		expect(standing({ before: "a" }, { files: "a" })).toEqual(open("interrupted"));
		expect(standing({ ...pass, reading: "timed_out" }, { files: "a" })).toEqual(open("timed_out"));
		expect(standing(pass, { files: "b" })).toEqual(open("outdated"));
		expect(standing({ ...pass, after: "b" }, { files: "b" })).toEqual(open("changed_during"));
		expect(standing({ ...pass, before: undefined }, { files: "a" })).toEqual(open("compare_failed"));
		expect(standing(pass, {})).toEqual(open("compare_failed"));
	});

	test("a remote one also needs the same work pushed, before and after", () => {
		const remote = { ...pass, pushed: "c1" };
		expect(standing(remote, { files: "a", pushed: "c1" }, true)).toEqual({ state: "passed" });
		expect(standing(remote, { files: "a" }, true)).toEqual({ state: "open", reason: "unpushed" });
		// Committed and pushed since: the files are the same, but the result was about the old commit.
		expect(standing(remote, { files: "a", pushed: "c2" }, true)).toEqual({ state: "open", reason: "outdated" });
		expect(standing({ ...remote, reading: "pending" }, { files: "a", pushed: "c1" }, true)).toEqual({ state: "open", reason: "pending" });
	});
});

describe("the list", () => {
	const TESTS: PlannedOutcome = { id: "quoted", outcome: "Quoted commas import correctly", check: "npm test" };
	const BUILD: PlannedOutcome = { id: "build", outcome: "The app still builds", check: "npm run build" };

	function listed(...outcomes: PlannedOutcome[]) {
		const ledger = new Ledger();
		const look: Look = { files: "a" };
		const plan = (input: Parameters<Ledger["plan"]>[0]) => ledger.plan(input, dir, look);
		if (outcomes.length > 0) plan({ outcomes });
		const run = (command: string, result: CheckResult["reading"] | CheckResult = "passed") => {
			const key = ledger.match(command, dir)!;
			expect(key).toBeDefined();
			const started = ledger.started(key);
			started.before = look.files;
			started.pushed = look.pushed;
			ledger.ended(key, started, typeof result === "string" ? { reading: result } : result, look.files);
		};
		const fail = (command: string, output: string, code = 1) => run(command, { reading: "failed", code, output });
		return { ledger, look, plan, run, fail, next: () => ledger.next(look), verdict: () => ledger.verdict(look), wire: () => ledger.wire(look, false) };
	}

	test("nothing listed is asked for once, and never passes", () => {
		const { next, verdict } = listed();
		const first = next();
		expect(first).toMatchObject({ action: "continue" });
		expect(first.action === "continue" && first.text).toContain("without listing what this task has to show");
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "no_plan" });
	});

	test("every outcome needs its own current pass", () => {
		const { ledger, look, run, next, verdict } = listed(TESTS, BUILD);
		expect(ledger.match("npm run lint", dir)).toBeUndefined();
		run("npm test");
		const sent = next();
		expect(sent.action === "continue" && sent.text).toContain("The app still builds: `npm run build` has no result yet");
		expect(sent.action === "continue" && sent.text).not.toContain("npm test");
		run("npm run build");
		expect(next()).toEqual({ action: "settle" });
		expect(verdict()).toEqual({ state: "passed" });
		look.files = "b";
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "outdated" });
	});

	test("distinct repairs go on; the same failure on the same files doesn't", () => {
		const { look, fail, run, next, verdict } = listed(TESTS);
		for (const [files, output] of [["a", "3 failed"], ["b", "2 failed"], ["c", "1 failed"]] as const) {
			look.files = files;
			fail("npm test", output);
			const sent = next();
			expect(sent.action === "continue" && sent.text).toContain("`npm test` fails (exit 1)");
		}
		// Back to an attempt that already failed.
		look.files = "b";
		fail("npm test", "2 failed");
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
		expect(verdict()).toEqual({ state: "failed" });
		look.files = "d";
		run("npm test");
		expect(next()).toEqual({ action: "settle" });
	});

	test("edits that never change the failure stop after four", () => {
		const { look, fail, next } = listed(TESTS);
		for (const files of ["a", "b", "c"]) {
			look.files = files;
			fail("npm test", "expected 2, got 3");
			expect(next().action).toBe("continue");
		}
		look.files = "d";
		fail("npm test", "expected 2, got 3");
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
	});

	test("a missing result is asked for again only after some progress", () => {
		const { look, run, next } = listed(TESTS, BUILD);
		expect(next().action).toBe("continue");
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
		run("npm test");
		expect(next().action).toBe("continue");
		look.files = "b";
		expect(next().action).toBe("continue");
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
	});

	test("the extra turns run out", () => {
		const { look, fail, next } = listed(TESTS);
		for (let turn = 0; turn < MAX_CONTINUATIONS; turn++) {
			look.files = `v${turn}`;
			fail("npm test", `failure number ${turn}`);
			expect(next().action).toBe("continue");
		}
		look.files = "last";
		fail("npm test", "yet another");
		expect(next()).toEqual({ action: "settle", ending: "budget" });
	});

	test("a failed check can't be swapped, dropped or reworded away", () => {
		const { plan, fail, run, verdict, wire } = listed(TESTS);
		fail("npm test", "1 failed");
		expect(plan({ outcomes: [{ ...TESTS, outcome: "Something imports", check: "npm test -- --grep easy" }] })).toContain("still has to pass as well");
		run("npm test -- --grep easy");
		expect(verdict()).toEqual({ state: "failed" });
		expect(wire()[0]!.title).toBe("Quoted commas import correctly");
		expect(plan({ withdraw: ["quoted"] })).toContain("stays");
		run("npm test");
		expect(verdict()).toEqual({ state: "passed" });
	});

	test("what the agent is sent back with reads as one sentence each", () => {
		const { next } = listed({ ...BUILD, outcome: "The app still builds." });
		const sent = next();
		expect(sent.action === "continue" && sent.text).toContain("- The app still builds: `npm run build` has no result yet.");
	});

	test("a check that keeps going out of date can't be swapped for one that doesn't", () => {
		const { plan, run, look, verdict } = listed(BUILD);
		run("npm run build");
		look.files = "saved by someone else";
		expect(plan({ outcomes: [{ ...BUILD, check: "node build-a-copy.js" }] })).toContain("still has to pass as well");
		run("node build-a-copy.js");
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "outdated" });
		run("npm run build");
		expect(verdict()).toEqual({ state: "passed" });
	});

	test("a command that never ran can be put right", () => {
		for (const [output, code] of [["pytset: command not found", 127], ['npm error Missing script: "npm test"', 1]] as const) {
			const { plan, fail, run, verdict } = listed({ ...TESTS, check: "pytset" });
			fail("pytset", output, code);
			plan({ outcomes: [{ ...TESTS, check: "pytest" }] });
			run("pytest");
			expect(verdict()).toEqual({ state: "passed" });
		}
	});

	test("the user's answer can change the job, and asks for a look at the list", () => {
		const { ledger, plan, run, next, verdict } = listed(TESTS, BUILD);
		run("npm test");
		run("npm run build");
		ledger.answered();
		const sent = next();
		expect(sent.action === "continue" && sent.text).toContain("answered a question");
		expect(plan({ withdraw: ["build"] })).not.toContain("stays");
		expect(next()).toEqual({ action: "settle" });
		expect(verdict()).toEqual({ state: "passed" });
		expect(plan({ withdraw: ["quoted"] })).toContain("stays");
		// A second answer asks for another look.
		ledger.answered();
		expect(next().action).toBe("continue");
		expect(next()).toMatchObject({ action: "settle" });
	});

	test("a blocked outcome isn't chased, and says what it needs", () => {
		const { plan, run, next, verdict, wire } = listed(TESTS, BUILD);
		expect(plan({ blocked: [{ id: "build", reason: "No Xcode here", needs: "" }] })).toContain("isn't marked blocked");
		plan({ blocked: [{ id: "build", reason: "No Xcode here", needs: "Build it once on a Mac" }] });
		run("npm test");
		expect(next()).toEqual({ action: "settle" });
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "blocked" });
		expect(wire()).toEqual([
			{ title: "Quoted commas import correctly", state: "passed" },
			{ title: "The app still builds", state: "blocked", needs: "Build it once on a Mac" },
		]);
		run("npm run build");
		expect(verdict()).toEqual({ state: "passed" });
	});

	test("CI that still runs keeps the task open, and is waited for a few times", () => {
		const { ledger, look, run, next, verdict, plan } = listed();
		plan({ outcomes: [{ id: "ci", outcome: "CI is green", check: "gh pr checks" }] });
		expect(ledger.remote).toBe(true);
		run("gh pr checks");
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "unpushed" });
		look.pushed = "c1";
		for (let wait = 0; wait < 3; wait++) {
			run("gh pr checks", { reading: "failed", code: 8 });
			expect(verdict()).toEqual({ state: "unconfirmed", reason: "pending" });
			expect(next().action).toBe("continue");
		}
		run("gh pr checks", { reading: "failed", code: 8 });
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
		run("gh pr checks");
		expect(verdict()).toEqual({ state: "passed" });
	});

	test("devices get the agent's words, cut to size, and never a command", () => {
		const { plan, wire, fail } = listed();
		expect(plan({ outcomes: [{ id: "x", outcome: `  Long\n${"word ".repeat(60)}`, check: "make secret-target" }, { ...BUILD, check: "echo ok" }] })).toContain('"build" isn\'t listed yet');
		fail("make secret-target", "boom");
		expect(wire()).toHaveLength(1);
		expect(Object.keys(wire()[0]!)).toEqual(["title", "state"]);
		expect(wire()[0]!.title.length).toBeLessThanOrEqual(120);
		expect(JSON.stringify(wire())).not.toContain("secret-target");
	});

	test("arguments of the wrong shape do no harm", () => {
		const { plan, verdict } = listed();
		expect(plan({ outcomes: "x", blocked: [null], withdraw: 5 } as never)).toContain("Nothing is listed yet");
		expect(plan({ outcomes: [{ id: 5, check: {} }] } as never)).toContain("needs an id");
		expect(verdict().reason).toBe("no_plan");
	});
});
