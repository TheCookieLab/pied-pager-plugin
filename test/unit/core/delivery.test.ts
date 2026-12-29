import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FormSchema } from "../../../core/protocol";
import { type CheckResult, type CheckRun, checkOf, commandProblem, failurePrint, Ledger, type Look, MAX_CONTINUATIONS, MERGED_CHECK, pickable, type PlannedOutcome, standing } from "../../../core/delivery";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pied-pager-delivery-")));
fs.mkdirSync(path.join(dir, "sub dir"));
fs.symlinkSync(dir, path.join(dir, "link"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const SAME_COMMIT = 'test "$(gh pr view --json headRefOid -q .headRefOid)" = "$(git rev-parse HEAD)"';

describe("a command that can prove something", () => {
	test.each([
		"npm test",
		"npm run build && npm test",
		"cargo test --lib 2>&1",
		"FAIL=1 make check > out.txt",
		"node -e 'process.exit(a || b ? 0 : 1); // | ;'",
		'python -c "\nimport csv\nassert csv"',
		"gh pr checks --required --interval 30 --watch 2>&1",
		"! grep -q TODO csv.js",
		MERGED_CHECK,
		`npm test && ${MERGED_CHECK}`,
		`[ "MERGED $(git rev-parse HEAD)" == "$(gh pr view --json state,headRefOid --jq '.state + " " + .headRefOid')" ]`,
		`test "$(gh pr view --json state,headRefOid -q 'select(.state == "MERGED") | .headRefOid')" = "$(git rev-parse HEAD)"`,
		`state=$(gh pr view --json state -q .state) && test "$state" = MERGED && ${SAME_COMMIT}`,
		// Other states say nothing about a merge, and are taken as before.
		'test "$(gh pr view --json state -q .state)" = OPEN',
		'test "$(gh pr view --json reviewDecision -q .reviewDecision)" = APPROVED',
		"gh pr view --json isDraft -q 'if .isDraft then error(\"draft\") else . end'",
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
		["gh pr view --json state", "whatever it finds"],
		["gh pr view", "whatever it finds"],
		["cd app && gh pr view --json state -q .state 2>&1", "whatever it finds"],
		["npm test && gh pr view --json state", "whatever it finds"],
		["GH_PAGER= gh pr view --json state", "whatever it finds"],
		["bash -c 'gh pr view --json state'", "whatever it finds"],
		["gh pr list --state merged", "whatever it finds"],
		["gh api repos/me/app/pulls/3", "whatever it finds"],
		["gh pr checks --json bucket", "whatever it finds"],
		['test -n "$(gh pr view --json state -q .state)"', "whatever it finds"],
		['[ "$(gh pr view --json state)" ]', "whatever it finds"],
		['echo "$(gh pr view --json state)"', "whether or not"],
		['test "$(gh pr view --json state -q .state)" = MERGED', "older pull request"],
		['[ "$(gh pr view --json state --jq .state)" = MERGED ]', "older pull request"],
		["state=$(gh pr view --json state -q .state) && test \"$state\" = MERGED", "older pull request"],
		["gh pr view --json state -q 'if .state == \"MERGED\" then .state else error(.state) end'", "older pull request"],
		["grep -q MERGED <(gh pr view --json state)", "older pull request"],
		['gh pr view && test "$(gh pr view --json state -q .state)" = MERGED', "older pull request"],
		['test "$(gh pr view --json mergedAt -q .mergedAt)" != null', "older pull request"],
		['test "$(gh pr list --state merged --head me --json number -q length)" = 1', "older pull request"],
		// Reading the commit isn't comparing it, and one written out goes stale with the next push.
		["grep -q MERGED <(gh pr view --json state,headRefOid) && git rev-parse HEAD", "older pull request"],
		[`test "$(gh pr view --json state,headRefOid -q '.state + " " + .headRefOid')" = "MERGED abc123"`, "older pull request"],
		[`test "$(gh pr view --json state -q .state)" = MERGED && ! ${SAME_COMMIT}`, "older pull request"],
		[`test "$(gh pr view --json state -q .state)" = MERGED && ${SAME_COMMIT.replace(" = ", " != ")}`, "older pull request"],
		[`test "$(gh pr view --json state -q .state)" = MERGED && ${SAME_COMMIT.replace(".headRefOid)", ".headRefOid; git rev-parse HEAD)")}`, "older pull request"],
		[`gh pr list --state merged && ${SAME_COMMIT}`, "older pull request"],
		["state=$(gh pr view --json state)", "whether or not"],
	])("not %p", (command, why) => expect(commandProblem(command)).toContain(why));
});

test("the merge check exits 0 only for this commit, merged", () => {
	const bin = path.join(dir, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\n[ -n "$FOUND" ] || exit 1\necho "$FOUND"\n', { mode: 0o755 });
	fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho abc123\n", { mode: 0o755 });
	const exits = (found: string) => spawnSync("bash", ["-c", MERGED_CHECK], { env: { PATH: `${bin}:${process.env.PATH}`, FOUND: found } }).status;
	expect(exits("MERGED abc123")).toBe(0);
	for (const found of ["OPEN abc123", "CLOSED abc123", "MERGED 0ld", ""]) expect(exits(found)).toBe(1);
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
	expect(failurePrint("bug\n\nnpm notice\nnpm notice New major version of npm available! 10.9.9 -> 12.2.3\nnpm notice\n\nexit 1")).toBe(failurePrint("bug\n\nexit 1"));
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
		/** The agent asks with these options, and the user picks some of them. */
		const ask = (options: string[], picked: string[], call = "ask") => {
			ledger.asked(call, options);
			ledger.answered(call, picked);
			ledger.heard();
		};
		return { ledger, look, plan, run, fail, ask, next: () => ledger.next(look), verdict: () => ledger.verdict(look), wire: () => ledger.wire(look, false) };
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

	const TAKE_OUT = "Take out: The app still builds";

	test("an answer keeps the task open until the agent settles it with its list", () => {
		const { ledger, plan, run, ask, next, verdict } = listed(TESTS, BUILD);
		run("npm test");
		run("npm run build");
		ask(["Yes", "No"], ["Yes"]);
		expect(verdict()).toEqual({ state: "unconfirmed" });
		const sent = next();
		expect(sent.action === "continue" && sent.text).toContain("`unchanged: true`");
		// Looking, offering and being turned down settle nothing.
		expect(plan({})).toContain("answered a question");
		plan({ offer: [{ id: "build" }] });
		plan({ outcomes: [{ ...TESTS, outcome: "Something imports" }] });
		plan({ outcomes: [TESTS], blocked: [{ id: "nope", reason: "a", needs: "b" }] });
		plan({ unchanged: true, blocked: [{ id: "build", reason: "", needs: "" }] });
		expect(verdict()).toEqual({ state: "unconfirmed" });
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
		// Neither runs again: an unchanged list keeps its results.
		expect(plan({ unchanged: true })).not.toContain("answered a question");
		expect(next()).toEqual({ action: "settle" });
		expect(verdict()).toEqual({ state: "passed" });
		// A second answer asks for another look, and one the agent hasn't read can't be settled.
		ledger.answered("later");
		plan({ unchanged: true });
		expect(verdict()).toEqual({ state: "unconfirmed" });
		expect(next().action).toBe("continue");
		ledger.heard();
		plan({ outcomes: [TESTS] });
		expect(verdict()).toEqual({ state: "passed" });
	});

	test("an open answer never hides a failure", () => {
		const { fail, run, ask, verdict } = listed(TESTS, BUILD);
		run("npm test");
		fail("npm run build", "boom");
		ask(["Yes"], ["Yes"]);
		expect(verdict()).toEqual({ state: "failed" });
	});

	test("only the user's pick takes an outcome off, and only that one", () => {
		const { plan, fail, run, ask, verdict, wire } = listed(TESTS, BUILD);
		run("npm test");
		fail("npm run build", "boom");
		expect(plan({ offer: [{ id: "build" }] })).toContain(`exactly "${TAKE_OUT}"`);
		expect(wire()).toHaveLength(2);
		ask([TAKE_OUT, "Keep it"], [TAKE_OUT]);
		expect(wire()).toEqual([{ title: "Quoted commas import correctly", state: "passed" }]);
		expect(verdict()).toEqual({ state: "unconfirmed" });
		plan({ unchanged: true });
		expect(verdict()).toEqual({ state: "passed" });
	});

	test.each<[string, (list: ReturnType<typeof listed>) => void]>([
		["an unrelated question", ({ ask }) => ask(["Tabs", "Spaces"], ["Tabs"])],
		["the same words typed into another question", ({ ask }) => ask(["Tabs"], [TAKE_OUT])],
		["the other option", ({ ask }) => ask([TAKE_OUT, "Keep it"], ["Keep it"])],
		["a question that closed, then answered late", ({ ledger, ask }) => {
			ledger.asked("closed", [TAKE_OUT]);
			ledger.unanswered("closed");
			ledger.answered("closed", [TAKE_OUT]);
			ask(["Yes"], ["Yes"]);
		}],
		["an offer replaced since it was asked", ({ ledger, plan }) => {
			ledger.asked("old", [TAKE_OUT]);
			plan({ offer: [{ id: "build", outcome: "The library builds", check: "npm run build:lib" }] });
			ledger.answered("old", [TAKE_OUT]);
		}],
		["an outcome that changed since it was offered", ({ ledger, plan }) => {
			ledger.asked("old", [TAKE_OUT]);
			plan({ outcomes: [{ ...BUILD, check: "npm run build -- --all" }] });
			ledger.answered("old", [TAKE_OUT]);
		}],
		["an offer already turned down", ({ ask }) => {
			ask([TAKE_OUT, "Keep it"], ["Keep it"]);
			ask([TAKE_OUT, "Keep it"], [TAKE_OUT], "again");
		}],
	])("%s changes nothing", (_name, happen) => {
		const list = listed(TESTS, BUILD);
		list.run("npm test");
		list.fail("npm run build", "boom");
		list.plan({ offer: [{ id: "build" }] });
		happen(list);
		list.ledger.heard();
		list.plan({ unchanged: true });
		expect(list.wire()[1]).toEqual({ title: "The app still builds", state: "failed" });
		expect(list.verdict()).toEqual({ state: "failed" });
	});

	test("a changed outcome needs proof from after the answer, and leaves the others alone", () => {
		const { plan, run, fail, ask, verdict, wire } = listed(TESTS, BUILD);
		run("npm test");
		run("npm run build");
		const change = { id: "build", outcome: "The library builds", check: "npm run build" };
		const label = "Change: The app still builds → The library builds";
		expect(plan({ offer: [change] })).toContain(`exactly "${label}"`);
		ask([label, "Keep it"], [label]);
		plan({ unchanged: true });
		expect(wire()).toEqual([
			{ title: "Quoted commas import correctly", state: "passed" },
			{ title: "The library builds", state: "open", reason: "not_run" },
		]);
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "not_run" });
		run("npm run build");
		expect(verdict()).toEqual({ state: "passed" });
		// A failure from before the change still stands.
		fail("npm run build", "boom");
		plan({ offer: [{ ...change, outcome: "Something builds" }] });
		ask(["Change: The library builds → Something builds"], ["Change: The library builds → Something builds"], "more");
		expect(wire()[1]).toEqual({ title: "Something builds", state: "failed" });
	});

	test("a changed outcome isn't proven by another check's pass from before the answer", () => {
		const { plan, run, ask, verdict, wire } = listed(TESTS, BUILD);
		run("npm test");
		const label = "Change: The app still builds → The library works";
		plan({ offer: [{ id: "build", outcome: "The library works", check: "npm run test:lib" }] });
		ask([label], [label]);
		// The new check never ran, so the agent may still pick another: one that passed before the answer.
		plan({ outcomes: [{ id: "build", outcome: "The library works", check: "npm test" }] });
		expect(wire()).toEqual([
			{ title: "Quoted commas import correctly", state: "passed" },
			{ title: "The library works", state: "open", reason: "not_run" },
		]);
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "not_run" });
		run("npm test");
		expect(verdict()).toEqual({ state: "passed" });
	});

	test("an offer has to say what changes, and which outcome it means", () => {
		const { plan } = listed(TESTS, BUILD, { ...BUILD, id: "twin", check: "make" });
		expect(plan({ offer: [{ id: "nope" }] })).toContain("isn't on the list");
		expect(plan({ offer: [{ id: "build" }] })).toContain("same words");
		expect(plan({ offer: [{ id: "quoted", check: "true" }] })).toContain("in new words");
		expect(plan({ offer: [{ id: "quoted", outcome: "Some commas import", check: "true" }] })).toContain("whether or not");
	});

	test("an option counts only as one free pick", () => {
		const field = (multi: boolean, options: Array<{ label: string; checked?: boolean; disabled?: boolean }>) => ({ kind: "choice" as const, name: "f", question: "Q", context: "", multi, select: false, other: true, required: true, options: options.map(option => ({ value: option.label, checked: false, disabled: false, ...option })) });
		const schema: FormSchema = { context: [], cards: [], fields: [field(false, [{ label: " Take  out: X " }, { label: "preselected", checked: true }, { label: "off", disabled: true }]), field(true, [{ label: "one of many" }])] };
		expect(pickable(schema)).toEqual(["Take out: X"]);
	});

	test("an outcome whose check was refused stays open beside one that passes", () => {
		const { plan, run, next, verdict, wire, look } = listed();
		look.pushed = "c1";
		const merged = { id: "merge", outcome: "The pull request is merged", check: "gh pr view --json state" };
		expect(plan({ outcomes: [TESTS, merged] })).toContain("succeeds whatever it finds");
		run("npm test");
		expect(wire().map(({ state }) => state)).toEqual(["passed", "open"]);
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "not_run" });
		const sent = next();
		expect(sent.action === "continue" && sent.text).toContain("The pull request is merged: it has no check yet");
		expect(next()).toEqual({ action: "settle", ending: "stalled" });
		plan({ outcomes: [{ ...merged, check: MERGED_CHECK }] });
		run(MERGED_CHECK, { reading: "failed", code: 1 });
		expect(verdict()).toEqual({ state: "failed" });
		run(MERGED_CHECK);
		expect(verdict()).toEqual({ state: "passed" });
		// Pushed again since: it was merged without this commit.
		look.pushed = "c2";
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "outdated" });
		look.pushed = undefined;
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "unpushed" });
	});

	test("an outcome without a check can be marked blocked", () => {
		const { plan, verdict, next } = listed({ ...BUILD, check: "echo ok" });
		expect(plan({ blocked: [{ id: "build", reason: "No Xcode here", needs: "Build it once on a Mac" }] })).toContain("build: blocked");
		expect(next()).toEqual({ action: "settle" });
		expect(verdict()).toEqual({ state: "unconfirmed", reason: "blocked" });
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
		expect(plan({ outcomes: [{ id: "x", outcome: `  Long\n${"word ".repeat(60)}`, check: "make secret-target" }, { ...BUILD, check: "echo ok" }] })).toContain('"build" is listed without a check');
		fail("make secret-target", "boom");
		expect(wire()).toHaveLength(2);
		expect(wire()[1]).toEqual({ title: "The app still builds", state: "open", reason: "not_run" });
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
