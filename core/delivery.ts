/**
 * What a followed task has to show before it counts as done. The agent lists the outcomes and the command that
 * proves each one ({@link Ledger.plan}); only that command's real results, on the files as they are now, settle
 * them. The {@link Ledger} says what is still missing, and when going on has stopped helping.
 *
 * Nothing here runs a command or judges an agent's words.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FollowReason, FollowState, WireOutcome } from "./protocol";

/** The tool the agent keeps its list with. */
export const FOLLOW_TOOL = "follow_through";

const MAX_OUTCOMES = 20;
const MAX_TITLE = 120;
const MAX_NEEDS = 200;
const MAX_COMMAND = 2_000;
/** The same failure on this many different versions of the files: the edits aren't reaching it. */
const SAME_FAILURE_LIMIT = 4;
/** How often the agent is asked to wait for something that still runs elsewhere. */
const PENDING_LIMIT = 3;
/** Extra turns one task may cost, whatever it still finds to do. An agent's own limit can be lower. */
export const MAX_CONTINUATIONS = 20;

// --- Commands

/** `cd` to one plain or quoted path, then the rest; anything the shell would expand is left alone. */
const LEADING_CD = /^cd[ \t]+(?:'([^'\n]+)'|"([^"$`\\\n]+)"|([^\s'"$`\\;&|<>(){}[\]*?!#]+))[ \t]*&&[ \t]*([\s\S]+)$/;

function realFolder(folder: string): string | undefined {
	try {
		return fs.realpathSync(folder);
	} catch {
		return undefined;
	}
}

/** One command in one folder. */
export interface Check {
	command: string;
	folder: string;
}

/** `command` as run from `cwd`, without a leading `cd` or a trailing `2>&1`. Undefined when its folder isn't there. */
export function checkOf(command: string, cwd: string): Check | undefined {
	let rest = command.trim();
	let folder = cwd;
	const match = LEADING_CD.exec(rest);
	if (match) {
		const quoted = match[1] ?? match[2];
		let target = quoted ?? match[3]!;
		if (quoted === undefined && /^~(\/|$)/.test(target)) target = path.join(os.homedir(), target.slice(1));
		folder = path.resolve(cwd, target);
		rest = match[4]!;
	}
	const real = realFolder(folder);
	return real === undefined ? undefined : { command: rest.trim().replace(/[ \t]+2>&1$/, ""), folder: real };
}

const keyOf = (check: Check): string => `${check.folder}\0${check.command}`;

/** Commands that succeed whatever the work is like. */
const PROVES_NOTHING = /^(?:echo|printf|true|:|ls|pwd|cd|cat|head|tail|sleep|exit|date|which|export|set|git[ \t]+(?:status|log|add|show|branch))(?:[ \t]|$)/;

/** `gh pr checks` or `gh pr view`, wherever it stands in a command, with what follows it. */
const PULL_REQUEST = /\bgh[ \t]+pr[ \t]+(?:checks|view)\b([^\n)|;&]*)/g;
/** Their flags that take a value of their own. */
const TAKES_VALUE = /^(?:-i|--interval|-q|--jq|-t|--template|--json)$/;

/**
 * Why a GitHub command could report on other work than this task's, or undefined when it can't. Without a
 * number it reads the pull request of the branch the agent is on, whose pushed commit Pied Pager can compare.
 */
function otherWork(command: string): string | undefined {
	if (/\bgh[ \t]+run[ \t]+(?:view|watch)\b/.test(command)) return "a run can belong to an older commit; use `gh pr checks`, which reads the pull request of the branch you're on";
	for (const [, rest] of command.matchAll(PULL_REQUEST)) {
		const words = rest!.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
		if (words.some((word, i) => /^(?:-R|--repo)/.test(word) || (!word.startsWith("-") && !/^\d?>/.test(word) && !TAKES_VALUE.test(words[i - 1] ?? "")))) {
			return "it names a pull request, which could be another one; leave the number, branch and repository out and run it on the pull request's own branch";
		}
	}
	return undefined;
}

/**
 * Why a command's exit status wouldn't prove anything, or undefined when it can. A pipe, `;`, `||` or `&` lets
 * a failure pass for success.
 */
export function commandProblem(command: string): string | undefined {
	const text = command.trim();
	if (!text) return "it is empty";
	if (text.length > MAX_COMMAND) return "it is too long; put it in a script file";
	const hides = "a pipe, `;`, `||`, `&` or a second line can hide a failure; use one plain command, joined with `&&` if it needs several, or put it in a script that exits non-zero on failure";
	let quote: string | undefined;
	let part = "";
	const parts: string[] = [];
	for (let i = 0; i < text.length; i++) {
		const char = text[i]!;
		if (char === "\\" && quote !== "'") {
			part += char + (text[++i] ?? "");
			continue;
		}
		if (quote) {
			if (char === quote) quote = undefined;
		} else if (char === "'" || char === '"') {
			quote = char;
		} else if (char === "&" && text[i + 1] === "&") {
			parts.push(part);
			part = "";
			i++;
			continue;
		} else if (char === "|" || char === ";" || char === "\n" || (char === "&" && text[i - 1] !== ">" && text[i + 1] !== ">")) {
			return hides;
		}
		part += char;
	}
	if (quote) return "a quote in it is never closed";
	parts.push(part);
	if (parts.every(piece => PROVES_NOTHING.test(piece.trim()))) return "it succeeds whether or not the work is right";
	return otherWork(text);
}

// --- Results

/** What the agent's host said about a finished check. Anything it doesn't clearly say is no result. */
export type Reading = "passed" | "failed" | "timed_out" | "interrupted";

export interface CheckResult {
	reading: Reading;
	/** The exit code, when the host gave one. */
	code?: number;
	/** What it printed. Compared with other failures here, and never kept or sent. */
	output?: string;
}

/** The work at one moment. */
export interface Look {
	/** The files; undefined when they couldn't be read. */
	files?: string;
	/** The commit, when the branch's remote copy is at it and no change is left out. */
	pushed?: string;
}

/** One run of a check. */
export interface CheckRun {
	/** The files when it started and when its result came; undefined when they couldn't be read. */
	before?: string;
	after?: string;
	/** For a check about something remote: the pushed commit it started on. */
	pushed?: string;
	/** Unset while it runs. */
	reading?: Reading | "pending";
	code?: number;
	/** What the failure looked like. */
	failure?: string;
}

/** A failure's output as one value, without what changes on every run: colours, times and addresses. */
export function failurePrint(output: string | undefined): string | undefined {
	if (!output?.trim()) return undefined;
	const steady = output
		.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
		.replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d\S*/g, "")
		.replace(/\b\d{1,2}:\d\d:\d\d(?:\.\d+)?/g, "")
		.replace(/duration_ms:?\s*[\d.]+/g, "")
		.replace(/\b\d+(?:\.\d+)?\s*(?:ns|µs|ms|s|secs?|seconds?|mins?|minutes?)\b/g, "")
		.replace(/\b0x[0-9a-f]+\b/gi, "")
		.replace(/\s+/g, " ");
	return createHash("sha256").update(steady).digest("hex");
}

/** GitHub's CLI says "still running" with an exit code of its own. */
function stillPending(check: Check, code: number | undefined): boolean {
	return code === 8 && /^gh[ \t]+pr[ \t]+checks(?:[ \t]|$)/.test(check.command);
}

/** The command never got to check anything, so replacing it drops no result. */
function neverRan(code: number | undefined, output: string | undefined): boolean {
	return code === 126 || code === 127 || /Missing script:|No rule to make target/.test(output ?? "");
}

export type Standing = { state: "passed" | "failed" } | { state: "open"; reason: FollowReason };

/** What the latest run says about the work as it is. An older one never stands in for it. */
export function standing(run: CheckRun | undefined, look: Look, remote = false): Standing {
	const open = (reason: FollowReason): Standing => ({ state: "open", reason });
	if (!run) return open("not_run");
	if (run.reading === undefined) return open("interrupted");
	if (run.reading === "timed_out" || run.reading === "interrupted") return open(run.reading);
	if (!run.before || !run.after || !look.files) return open("compare_failed");
	if (run.before !== run.after) return open("changed_during");
	if (run.after !== look.files) return open("outdated");
	// A remote result is about what was pushed when it was asked for, not about the files here.
	if (remote && !look.pushed) return open("unpushed");
	if (remote && run.pushed !== look.pushed) return open("outdated");
	return run.reading === "pending" ? open("pending") : { state: run.reading };
}

// --- The list

export interface PlannedOutcome {
	id: string;
	outcome: string;
	check: string;
	remote?: boolean;
}

/** One call of {@link FOLLOW_TOOL}. */
export interface PlanInput {
	outcomes?: PlannedOutcome[];
	blocked?: Array<{ id: string; reason: string; needs: string }>;
	withdraw?: string[];
}

interface Outcome {
	id: string;
	title: string;
	remote: boolean;
	/** Every one has to pass. More than one when a check that had already run was swapped for another. */
	checks: Check[];
	/** What the agent can't get past, and the least that would. */
	blocked?: { reason: string; needs: string };
}

interface CheckRecord {
	runs: number;
	latest?: CheckRun;
	/** It passed or failed at least once for real. */
	judged: boolean;
	/** The versions of the files each failure was seen on. */
	seen: Map<string, Set<string>>;
}

interface Gap {
	/** The same words twice mean nothing new happened in between. */
	signature: string;
	text: string;
	/** Going on won't help. */
	stuck?: boolean;
	pending?: boolean;
}

export type Ending = "stalled" | "budget";
export type Next = { action: "settle"; ending?: Ending } | { action: "continue"; text: string };

const clean = (text: unknown, limit: number): string => {
	const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
	return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(item => item && typeof item === "object") : []);

const WHY: Partial<Record<FollowReason, string>> = {
	not_run: "has no result yet. Run it.",
	outdated: "is out of date, because a file in the project was saved after its last result, by you or by something else (`git status` and the newest file times show which). Run it again.",
	changed_during: "had files change while it ran. If it writes files itself, have Git ignore them (or commit to their final content), then run it again.",
	timed_out: "timed out. Give it more time, or find out why it hangs.",
	interrupted: "was cut off before it gave a result. Run it again.",
	compare_failed: "ran while the files couldn't be compared. Run it again.",
	unpushed: "is about the remote, but not everything here is committed and pushed. If the user's request covers pushing, push and run it again; otherwise mark it blocked.",
	pending: "is still running remotely. Wait for it (`gh pr checks --watch`, say), then run the check again.",
};

/** One task's outcomes, their checks and what came of them. */
export class Ledger {
	private outcomes: Outcome[] = [];
	private readonly records = new Map<string, CheckRecord>();
	private readonly told = new Set<string>();
	/** The user answered a question and the agent hasn't gone back to its list. */
	private answeredSince = false;
	/** How many answers came, so each one asks for its own look at the list. */
	private answers = 0;
	private continued = 0;
	private waits = 0;

	/** Something was listed. */
	get planned(): boolean {
		return this.outcomes.length > 0;
	}

	/** One of the checks is about something remote. */
	get remote(): boolean {
		return this.outcomes.some(outcome => outcome.remote);
	}

	/** Extra turns so far. */
	get continuations(): number {
		return this.continued;
	}

	/** The user answered one of the agent's questions, which may change what done means. */
	answered(): void {
		this.answers++;
		this.answeredSince = this.planned;
	}

	/** Take the agent's changes to the list. Returns what it should know, then where everything stands. */
	plan(input: PlanInput, cwd: string, look: Look): string {
		const notes: string[] = [];
		// Only the user can make the job smaller.
		const mayNarrow = this.answeredSince;
		for (const id of Array.isArray(input.withdraw) ? input.withdraw : []) {
			const outcome = this.find(id);
			if (!outcome) notes.push(`"${clean(id, 60)}" isn't on the list.`);
			else if (mayNarrow) this.outcomes = this.outcomes.filter(other => other !== outcome);
			else notes.push(`"${outcome.id}" stays: an outcome comes off only after the user answered a question about it. If it can't be done, mark it blocked.`);
		}
		for (const item of list(input.outcomes)) this.put(item, cwd, mayNarrow, notes);
		for (const item of list(input.blocked)) {
			const outcome = this.find(item.id);
			const reason = clean(item.reason, MAX_NEEDS);
			const needs = clean(item.needs, MAX_NEEDS);
			if (!outcome) notes.push(`"${clean(item.id, 60)}" isn't on the list.`);
			else if (!reason || !needs) notes.push(`"${outcome.id}" isn't marked blocked: say why, and the least the user would have to do.`);
			else outcome.blocked = { reason, needs };
		}
		this.answeredSince = false;
		return [...notes, this.status(look)].join("\n");
	}

	/** The check a command is, if it's on the list. */
	match(command: string, cwd: string): string | undefined {
		const ran = checkOf(command, cwd);
		const key = ran && keyOf(ran);
		return key !== undefined && this.outcomes.some(outcome => outcome.checks.some(check => keyOf(check) === key)) ? key : undefined;
	}

	started(key: string): CheckRun {
		const run: CheckRun = {};
		const record = this.record(key);
		record.runs++;
		record.latest = run;
		return run;
	}

	/** A run's result came, with the files as they were then. */
	ended(key: string, run: CheckRun, result: CheckResult, files: string | undefined): void {
		const check = this.outcomes.flatMap(outcome => outcome.checks).find(other => keyOf(other) === key);
		run.after = files;
		if (result.code !== undefined) run.code = result.code;
		run.reading = result.reading === "failed" && check && stillPending(check, result.code) ? "pending" : result.reading;
		const record = this.record(key);
		if (run.reading === "passed" || (run.reading === "failed" && !neverRan(result.code, result.output))) record.judged = true;
		if (run.reading !== "failed") return;
		run.failure = failurePrint(result.output);
		if (run.failure && files) record.seen.set(run.failure, (record.seen.get(run.failure) ?? new Set()).add(files));
	}

	/** The agent is about to stop: what it should go back to, or that nothing is left to try. */
	next(look: Look): Next {
		const gaps = this.gaps(look);
		const fresh = gaps.filter(gap => !gap.stuck && !this.told.has(gap.signature));
		if (fresh.length === 0) return { action: "settle", ...(gaps.length > 0 ? { ending: "stalled" as const } : {}) };
		if (this.continued >= MAX_CONTINUATIONS) return { action: "settle", ending: "budget" };
		this.continued++;
		if (gaps.some(gap => gap.pending)) this.waits++;
		for (const gap of gaps) this.told.add(gap.signature);
		return { action: "continue", text: continueText(gaps.map(gap => gap.text), this.planned) };
	}

	/** How it all stands. Without a list there is nothing to vouch for. */
	verdict(look: Look): { state: Exclude<FollowState, "following">; reason?: FollowReason } {
		if (!this.planned) return { state: "unconfirmed", reason: look.files ? "no_plan" : "compare_failed" };
		const all = this.outcomes.map(outcome => this.stands(outcome, look));
		if (all.every(({ state }) => state === "passed")) return { state: "passed" };
		if (all.some(({ state }) => state === "failed")) return { state: "failed" };
		const open = all.find(({ state }) => state === "open");
		return { state: "unconfirmed", reason: open?.reason ?? "blocked" };
	}

	/** The list as devices see it: the agent's words for each outcome, never a command. */
	wire(look: Look, live: boolean): WireOutcome[] {
		return this.outcomes.map(outcome => {
			const { state, reason } = this.stands(outcome, look);
			const running = live && state === "open" && outcome.checks.some(check => {
				const latest = this.records.get(keyOf(check))?.latest;
				return latest !== undefined && latest.reading === undefined;
			});
			return {
				title: outcome.title,
				state: running ? "running" : state,
				...(reason && !running ? { reason } : {}),
				...(state === "blocked" ? { needs: outcome.blocked!.needs } : {}),
			};
		});
	}

	// --- inside

	private find(id: unknown): Outcome | undefined {
		return this.outcomes.find(outcome => outcome.id === clean(id, 60));
	}

	private record(key: string): CheckRecord {
		let record = this.records.get(key);
		if (!record) this.records.set(key, (record = { runs: 0, judged: false, seen: new Map() }));
		return record;
	}

	private put(item: Record<string, unknown>, cwd: string, mayNarrow: boolean, notes: string[]): void {
		const id = clean(item.id, 60);
		const title = clean(item.outcome, MAX_TITLE);
		const command = typeof item.check === "string" ? item.check : "";
		if (!id || !title) return void notes.push("An outcome needs an id and a sentence saying what is true once it's done.");
		const existing = this.find(id);
		const problem = commandProblem(command);
		const check = problem ? undefined : checkOf(command, cwd);
		if (!check) return void notes.push(`"${id}" ${existing ? "keeps its check" : "isn't listed yet"}. Its command can't prove it: ${problem ?? "the folder it changes to doesn't exist"}.`);
		const remote = item.remote === true || /^gh[ \t]/.test(check.command);
		if (!existing) {
			if (this.outcomes.length >= MAX_OUTCOMES) return void notes.push(`"${id}" isn't listed: ${MAX_OUTCOMES} outcomes is the most. Combine some.`);
			this.outcomes.push({ id, title, remote, checks: [check] });
			return;
		}
		if (title !== existing.title) {
			if (mayNarrow) existing.title = title;
			else notes.push(`"${id}" keeps its wording, "${existing.title}". List anything new as an outcome of its own.`);
		}
		delete existing.blocked;
		existing.remote ||= remote;
		if (existing.checks.some(other => keyOf(other) === keyOf(check))) return;
		// A check that gave a result can't be traded for an easier one, or for one that never goes out of date.
		const kept = mayNarrow ? [] : existing.checks.filter(other => this.records.get(keyOf(other))?.judged);
		if (kept.length > 0) notes.push(`"${id}" now needs both: \`${kept.map(other => other.command).join("`, `")}\` has already run, so it still has to pass as well.`);
		existing.checks = [...kept, check];
	}

	/** Its first check that isn't settled, or `passed`. */
	private stands(outcome: Outcome, look: Look): { state: WireOutcome["state"]; reason?: FollowReason; check?: Check } {
		const all = outcome.checks.map(check => ({ check, ...standing(this.records.get(keyOf(check))?.latest, look, outcome.remote) }));
		const worst = all.find(({ state }) => state === "failed") ?? all.find(({ state }) => state === "open");
		if (!worst) return { state: "passed" };
		return outcome.blocked ? { state: "blocked", check: worst.check } : worst;
	}

	private gaps(look: Look): Gap[] {
		// Without a look at the files no result could ever count.
		if (!look.files) return [];
		if (!this.planned) return [{ signature: "no_plan", text: "" }];
		const gaps: Gap[] = [];
		if (this.answeredSince) gaps.push({ signature: `answer ${this.answers}`, text: `The user has answered a question since you last updated the list. Call \`${FOLLOW_TOOL}\` to change what the answer changes, or with no arguments if it changes nothing.` });
		const settled = this.outcomes.filter(outcome => this.stands(outcome, look).state === "passed").length;
		for (const outcome of this.outcomes) {
			const { state, reason, check } = this.stands(outcome, look);
			if ((state !== "failed" && state !== "open") || !check) continue;
			const record = this.record(keyOf(check));
			const run = record.latest;
			const about = `${outcome.title.replace(/[.:]+$/, "")}: \`${check.command}\``;
			if (state === "failed") {
				const same = run?.failure ? (record.seen.get(run.failure)?.size ?? 0) : 0;
				gaps.push({
					signature: ["failed", outcome.id, check.command, look.files, run?.failure ?? run?.code ?? ""].join("\0"),
					stuck: same >= SAME_FAILURE_LIMIT,
					text: `${about} fails${run?.code === undefined ? "" : ` (exit ${run.code})`}. Find the cause, fix it, then run it again.`,
				});
				continue;
			}
			const pending = reason === "pending";
			// A missing result is worth asking for again once the agent got somewhere: a change, a run or another
			// outcome settled. One that was cut off is retried once for the same files.
			const since = pending ? record.runs : reason === "not_run" || reason === "outdated" ? [record.runs, settled, look.files].join() : look.files;
			gaps.push({
				signature: [reason, outcome.id, check.command, since, reason === "unpushed" ? (look.pushed ?? "") : ""].join("\0"),
				text: `${about} ${WHY[reason!] ?? "has no result that counts. Run it again."}`,
				...(pending ? { pending, stuck: this.waits >= PENDING_LIMIT } : {}),
			});
		}
		return gaps;
	}

	private status(look: Look): string {
		if (!this.planned) return "Nothing is listed yet.";
		const lines = this.outcomes.map(outcome => {
			const { state, reason, check } = this.stands(outcome, look);
			const command = `\`${(check ?? outcome.checks[0]!).command}\``;
			if (state === "blocked") return `- ${outcome.id}: blocked. ${outcome.blocked!.reason}`;
			if (state === "open") return `- ${outcome.id}: open (${reason!.replaceAll("_", " ")}), ${command}`;
			return `- ${outcome.id}: ${state}, ${command}`;
		});
		return ["Where it stands:", ...lines, "Run each open check exactly as listed, as its own command, after your last edit. Earlier runs of a check you've only just listed don't count."].join("\n");
	}
}

// --- What the agent reads

export const TOOL_DESCRIPTION = [
	"Keep the list of what has to be true before this followed task is done, each with the command that proves it.",
	"Pied Pager reads the results of those commands itself, so never report a result here.",
	"Call it once you understand the task, whenever the list changes, and with no arguments to see where everything stands.",
].join(" ");

/** The words for each argument, shared by both agents' schemas. */
export const TOOL_ARGUMENTS = {
	outcomes: "Outcomes to add, or to change by id",
	id: "Short and stable, such as \"old-files\"",
	outcome: "What is true once it's done, in plain words for the user, such as \"Older files still import\". It shows on their phone: no commands, paths or secrets.",
	check: "The exact command that exits 0 only when this is true. One plain command: no pipe, `;`, `||` or `&`. It counts only when you run it as written, on its own.",
	remote: "The check is about something remote, such as a pull request's CI, so it counts only for work that is pushed. For CI use `gh pr checks`, without a number, on the pull request's own branch.",
	blocked: "Outcomes you can't get past with what you're allowed to do",
	reason: "What stops you, and what you tried",
	needs: "The least the user would have to do, in one plain sentence. It shows on their phone.",
	withdraw: "Ids to drop. Only after the user answered a question that takes them out of the task.",
} as const;

export const OPENING = [
	"Pied Pager's Follow through is on for this task. The user has stepped away and wants the outcome they asked for, without being asked to say \"go on\".",
	`1. Work out what done means from the request, the project's own instructions, the code you change, its tests, build scripts and CI configuration. List each required outcome with \`${FOLLOW_TOOL}\`: the behaviour that was asked for, what must keep working, and every check the project requires. If the project has no tests, exercise the behaviour with a small regression test or script that exits non-zero when it's wrong.`,
	"2. Run each check exactly as you listed it, as its own command. Any change to the files puts earlier results out of date, so finish editing and then run them.",
	"3. When a check fails, find the cause, fix it and run it again. Try something different each time. Never weaken a check, shrink the task or leave a failure out.",
	"4. Ask the user only for a decision that is really theirs. If something is out of reach, mark that outcome blocked and finish the rest.",
	"5. This gives you no new permissions. Commit, push, open a pull request, merge, publish or deploy only if the request says so. If it does, list the pull request's review and CI as outcomes too.",
	"When you finish, say briefly what passed, what wasn't covered and anything still open. If the user told you not to run something, don't.",
].join("\n");

export function continueText(gaps: readonly string[], planned: boolean): string {
	if (!planned) return `${OPENING}\n\nYou stopped without listing what this task has to show. Do that now with \`${FOLLOW_TOOL}\`, run the checks, then finish.`;
	return [
		"Pied Pager is following this task, and it isn't done yet:",
		...gaps.map(gap => `- ${gap}`),
		`Carry on with what the user asked for. If something is out of reach, mark it blocked with \`${FOLLOW_TOOL}\` and say what it needs. If the user asked you to stop before this, or it isn't permitted, don't do it.`,
	].join("\n");
}
