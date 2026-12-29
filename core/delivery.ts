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
import type { FollowReason, FollowState, FormSchema, WireOutcome } from "./protocol";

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
const PULL_REQUEST = /\bgh[ \t]+pr[ \t]+(?:checks|view)\b((?:'[^']*'|"[^"]*"|[^\n)|;&'"])*)/g;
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

/** GitHub's CLI anywhere in a command, so what it says is about the remote. */
const ASKS_GITHUB = /(?:^|[\s"'`(])gh[ \t]+(?:pr|run|api|issue|release|workflow)\b/;
/** What may stand in front of a command without changing whether it succeeds. */
const IN_FRONT = /^(?:[({!][ \t]*|(?:env|command|time|exec|(?:ba|z)?sh[ \t]+-l?c|timeout[ \t]+\S+|[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s'"]*))[ \t]+["']?)+/;
/** Commands of GitHub's CLI that succeed once they could look, whatever they found. */
const LOOKUP = /^gh[ \t]+(?:pr[ \t]+(?:view|list|status|diff)|issue[ \t]+(?:view|list|status)|run[ \t]+list|api)(?=[ \t]|$)/;
/** With these `gh pr checks` prints or opens the checks, and no longer fails with them. */
const ONLY_SHOWS = /[ \t](?:--json|--web|-w)(?=[ \t=]|$)/;
/** A `--jq` program that fails by itself, which GitHub's CLI passes on. */
const JQ_FAILS = /[ \t](?:-q|--jq)[ \t=].*\b(?:error[ \t]*\(|halt_error\b)/;

/** `part` with everything it substitutes, as in `$(…)`, replaced by one mark and added to `inner`. */
function outside(part: string, inner: string[] = []): string {
	let out = "";
	let depth = 0;
	let ticked = false;
	let from = 0;
	for (let i = 0; i < part.length; i++) {
		const char = part[i]!;
		if (depth === 0 && char === "`") {
			if (!ticked) {
				out += SUBSTITUTED;
				from = i + 1;
			} else inner.push(part.slice(from, i));
			ticked = !ticked;
		} else if (ticked) continue;
		else if (depth === 0 && /[$<]/.test(char) && part[i + 1] === "(") {
			out += SUBSTITUTED;
			depth = 1;
			i++;
			from = i + 1;
		} else if (depth > 0) {
			depth += char === "(" ? 1 : char === ")" ? -1 : 0;
			if (depth === 0) inner.push(part.slice(from, i));
		} else out += char;
	}
	return out;
}
const SUBSTITUTED = "\uFFFC";
/** A test that only asks whether something was printed. */
const ANY_ANSWER = new RegExp(`^(?:test|\\[\\[?)[ \\t]+(?:-n[ \\t]+)?"?${SUBSTITUTED}"?(?:[ \\t]+\\]\\]?)?$`);
/** `name=$(…)`, which keeps an answer and judges nothing. */
const KEEPS_ANSWER = new RegExp(`^[A-Za-z_]\\w*="?${SUBSTITUTED}"?$`);

/** How one command of several uses GitHub's CLI: it only looks something up, it compares what it found, or neither. */
function lookupUse(part: string): "bare" | "compared" | undefined {
	const outer = outside(part);
	const asks = ASKS_GITHUB.test(part);
	if (asks && KEEPS_ANSWER.test(outer)) return undefined;
	const command = outer.replace(IN_FRONT, "");
	if ((LOOKUP.test(command) && !JQ_FAILS.test(part)) || (/^gh[ \t]+pr[ \t]+checks[ \t]/.test(command) && ONLY_SHOWS.test(command))) return "bare";
	if (asks && ANY_ANSWER.test(command)) return "bare";
	return (asks || /\$/.test(part)) && /^(?:test|\[\[?|grep|case)[ \t]/.test(command) ? "compared" : undefined;
}

/** Reads a pull request of the branch, by itself or from a list. */
const READS_PULL_REQUEST = /\bgh[ \t]+pr[ \t]+(?:view|list)\b/;
/** `test "$(…)" = "$(…)"`, where either side may start with the state. */
const COMPARES_TWO = new RegExp(`^(?:test|\\[\\[?)[ \\t]+"?(?:MERGED[ \\t]+)?${SUBSTITUTED}"?[ \\t]+==?[ \\t]+"?(?:MERGED[ \\t]+)?${SUBSTITUTED}"?(?:[ \\t]+\\]\\]?)?$`);

/** It compares the commit a pull request ends in with the one here. */
function comparesCommit(part: string): boolean {
	const inner: string[] = [];
	if (!COMPARES_TWO.test(outside(part, inner))) return false;
	const here = inner.findIndex(command => /^git[ \t]+rev-parse[ \t]+(?:--verify[ \t]+)?HEAD$/.test(command.trim()));
	const there = inner[1 - here]?.trim() ?? "";
	return here >= 0 && /^gh[ \t]/.test(there) && READS_PULL_REQUEST.test(there) && /\bheadRefOid\b/.test(there) && !/[;|&\n]/.test(there.replace(/'[^']*'|"[^"]*"/g, ""));
}

/**
 * A pull request is said to be merged without a look at which commit was. A branch name can be used again, and
 * GitHub's CLI then finds the older pull request, which is merged whatever happened to the commit here.
 */
function mergedWithoutCommit(command: string, parts: string[], uses: Array<ReturnType<typeof lookupUse>>): boolean {
	if (!READS_PULL_REQUEST.test(command) || !/merged/i.test(command)) return false;
	return !parts.some(comparesCommit) || !parts.some((part, i) => uses[i] === "compared" && /merged/i.test(part));
}

/** A pull request's state and commit in one comparison, for the agent to copy. */
export const MERGED_CHECK = `test "$(gh pr view --json state,headRefOid -q '.state + " " + .headRefOid')" = "MERGED $(git rev-parse HEAD)"`;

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
	const pieces = parts.map(piece => piece.trim());
	if (pieces.every(piece => PROVES_NOTHING.test(piece) || KEEPS_ANSWER.test(outside(piece)))) return "it succeeds whether or not the work is right";
	const uses = pieces.map(lookupUse);
	if (uses.includes("bare") && !uses.includes("compared")) {
		return `looking something up on GitHub succeeds whatever it finds; use a command that exits 0 only in the state you need, such as \`${MERGED_CHECK}\` for a merge, or \`gh pr checks\` (without --json or --web) for CI`;
	}
	const other = otherWork(text);
	if (other) return other;
	if (mergedWithoutCommit(text, pieces, uses)) return `an older pull request from a branch of the same name would pass it too; compare the commit as well as the state, with \`${MERGED_CHECK}\``;
	return undefined;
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

/** A failure's output as one value, without what changes from run to run: colours, npm's update notices, times and addresses. */
export function failurePrint(output: string | undefined): string | undefined {
	if (!output?.trim()) return undefined;
	const steady = output
		.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
		.replace(/^npm notice.*$/gm, "")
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

const UNSETTLED = `The user has answered a question since you last updated the list. Call \`${FOLLOW_TOOL}\` with what the answer adds, or with \`unchanged: true\` if the list already says it all. An answer takes nothing off by itself: that needs an \`offer\` the user picks.`;

export interface PlannedOutcome {
	id: string;
	outcome: string;
	check: string;
	remote?: boolean;
}

/** A change that makes the task smaller or different, for the user to accept. */
export interface OfferedChange {
	id: string;
	/** What to require instead. Without it the outcome comes off. */
	outcome?: string;
	check?: string;
	remote?: boolean;
}

/** One call of {@link FOLLOW_TOOL}. */
export interface PlanInput {
	outcomes?: PlannedOutcome[];
	blocked?: Array<{ id: string; reason: string; needs: string }>;
	offer?: OfferedChange[];
	/** The user's answers so far change nothing on the list. */
	unchanged?: boolean;
}

/** Words as compared between an offer and an option: spacing is the dialog's business. */
const words = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The options of a question that can stand for a change to the list: one pick out of several, which the user
 * makes themselves. A preselected one could be sent along unread.
 */
export function pickable(schema: FormSchema): string[] {
	return schema.fields.flatMap(field => (field.kind === "choice" && !field.multi ? field.options.filter(option => !option.disabled && !option.checked).map(option => words(option.label)) : []));
}

interface Outcome {
	id: string;
	title: string;
	remote: boolean;
	/** Every one has to pass. More than one when a check that had already run was swapped for another, none while nothing offered could prove it. */
	checks: Check[];
	/** Goes up when what it asks for changes, so an offer made before that is void. */
	revision: number;
	/** The user changed what it asks for: only runs that started after this many, of any check, count. */
	provenAfter?: number;
	/** What the agent can't get past, and the least that would. */
	blocked?: { reason: string; needs: string };
}

/** A change the user can accept by picking the option with exactly its label. */
interface Offer {
	label: string;
	outcome: Outcome;
	revision: number;
	/** What to require instead; without it the outcome comes off. */
	instead?: { title: string; check: Check; remote: boolean };
}

interface CheckRecord {
	runs: number;
	latest?: CheckRun;
	/** The latest run's place among the runs of every check. */
	place: number;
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

/** The check an argument names, or why it can't be one. */
function readCheck(item: Record<string, unknown>, cwd: string): { check?: Check; remote: boolean; problem?: string } {
	const command = typeof item.check === "string" ? item.check : "";
	const problem = commandProblem(command);
	const check = problem ? undefined : checkOf(command, cwd);
	const remote = item.remote === true || ASKS_GITHUB.test(command);
	return check ? { check, remote } : { remote, problem: problem ?? "the folder it changes to doesn't exist" };
}

/** One task's outcomes, their checks and what came of them. */
export class Ledger {
	private outcomes: Outcome[] = [];
	private readonly records = new Map<string, CheckRecord>();
	/** Runs of every check so far, in the order they started. */
	private runs = 0;
	private readonly told = new Set<string>();
	/** Answers the user gave, those the agent has read, and those it has settled with its list. */
	private answers = 0;
	private read = 0;
	private reconciled = 0;
	/** By outcome id: a newer offer replaces the last one. */
	private readonly offers = new Map<string, Offer>();
	/** The offers each open question carries. */
	private readonly asks = new Map<string, Offer[]>();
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

	/** An answer the list doesn't reflect yet, so what done means is open. */
	private get unsettled(): boolean {
		return this.planned && this.reconciled < this.answers;
	}

	/** The agent asks the user something, with these options to pick from. */
	asked(call: string, options: readonly string[]): void {
		this.asks.set(call, [...this.offers.values()].filter(offer => options.includes(offer.label)));
	}

	/** A question closed without an answer. */
	unanswered(call: string): void {
		this.asks.delete(call);
	}

	/**
	 * The user answered a question of the agent's, which may change what done means. It changes the list itself
	 * only where they picked an option the question offered for that, while the offer still stands.
	 */
	answered(call?: string, picked: readonly string[] = []): void {
		const asked = call === undefined ? [] : (this.asks.get(call) ?? []);
		if (call !== undefined) this.asks.delete(call);
		for (const offer of asked) {
			const { outcome, instead } = offer;
			if (this.offers.get(outcome.id) !== offer) continue;
			// Asked and answered: turning it down is final too, until it's offered again.
			this.offers.delete(outcome.id);
			if (!picked.some(label => words(label) === offer.label) || outcome.revision !== offer.revision || !this.outcomes.includes(outcome)) continue;
			if (!instead) {
				this.outcomes = this.outcomes.filter(other => other !== outcome);
				continue;
			}
			outcome.title = instead.title;
			outcome.checks = [instead.check];
			outcome.remote = instead.remote;
			outcome.provenAfter = this.runs;
			outcome.revision++;
			delete outcome.blocked;
		}
		this.answers++;
		// Before there is a list, whatever it ends up saying comes after the answer.
		if (!this.planned) this.reconciled = this.answers;
	}

	/** The agent starts a new message, so it has read every answer so far. */
	heard(): void {
		this.read = this.answers;
	}

	/** Take the agent's changes to the list. Returns what it should know, then where everything stands. */
	plan(input: PlanInput, cwd: string, look: Look): string {
		const refused: string[] = [];
		const notes: string[] = [];
		const outcomes = list(input.outcomes);
		const blocked = list(input.blocked);
		for (const item of outcomes) this.put(item, cwd, notes, refused);
		for (const item of blocked) {
			const outcome = this.find(item.id);
			const reason = clean(item.reason, MAX_NEEDS);
			const needs = clean(item.needs, MAX_NEEDS);
			if (!outcome) refused.push(`"${clean(item.id, 60)}" isn't on the list.`);
			else if (!reason || !needs) refused.push(`"${outcome.id}" isn't marked blocked: say why, and the least the user would have to do.`);
			else outcome.blocked = { reason, needs };
		}
		for (const item of list(input.offer)) this.offer(item, cwd, notes, refused);
		// Only a word on the list itself settles an answer: not a look at it, an offer or a change that was refused.
		if (refused.length === 0 && (outcomes.length > 0 || blocked.length > 0 || input.unchanged === true)) this.reconciled = Math.max(this.reconciled, this.read);
		return [...refused, ...notes, this.status(look)].join("\n");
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
		record.place = ++this.runs;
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
		// Every check passes, but the answer may ask for something none of them shows.
		if (all.every(({ state }) => state === "passed")) return { state: this.unsettled ? "unconfirmed" : "passed" };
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
		if (!record) this.records.set(key, (record = { runs: 0, place: 0, judged: false, seen: new Map() }));
		return record;
	}

	private put(item: Record<string, unknown>, cwd: string, notes: string[], refused: string[]): void {
		const id = clean(item.id, 60);
		const title = clean(item.outcome, MAX_TITLE);
		if (!id || !title) return void refused.push("An outcome needs an id and a sentence saying what is true once it's done.");
		const existing = this.find(id);
		const { check, remote, problem } = readCheck(item, cwd);
		if (!existing && this.outcomes.length >= MAX_OUTCOMES) return void refused.push(`"${id}" isn't listed: ${MAX_OUTCOMES} outcomes is the most. Combine some.`);
		if (!check) {
			// What was asked for stays asked for, whatever becomes of its check.
			if (!existing) this.outcomes.push({ id, title, remote: false, checks: [], revision: 0 });
			return void refused.push(`"${id}" ${!existing || existing.checks.length === 0 ? "is listed without a check, so it stays open" : "keeps its check"}. This command can't prove it: ${problem}.`);
		}
		if (!existing) return void this.outcomes.push({ id, title, remote, checks: [check], revision: 0 });
		if (title !== existing.title) refused.push(`"${id}" keeps its wording, "${existing.title}". List anything new as an outcome of its own; to change this one, \`offer\` it to the user.`);
		delete existing.blocked;
		existing.remote ||= remote;
		if (existing.checks.some(other => keyOf(other) === keyOf(check))) return;
		// A check that gave a result can't be traded for an easier one, or for one that never goes out of date.
		const kept = existing.checks.filter(other => this.records.get(keyOf(other))?.judged);
		if (kept.length > 0) notes.push(`"${id}" now needs both: \`${kept.map(other => other.command).join("`, `")}\` has already run, so it still has to pass as well.`);
		existing.checks = [...kept, check];
		existing.revision++;
	}

	/** Prepare a change only the user can make. Nothing changes until they pick it. */
	private offer(item: Record<string, unknown>, cwd: string, notes: string[], refused: string[]): void {
		const id = clean(item.id, 60);
		const outcome = this.find(id);
		if (!outcome) return void refused.push(`"${id}" isn't on the list.`);
		const twin = this.outcomes.some(other => other !== outcome && other.title === outcome.title);
		if (twin) return void refused.push(`"${id}" can't be offered: another outcome has the same words, so the user couldn't tell which one they decide on.`);
		const title = clean(item.outcome, MAX_TITLE);
		let instead: Offer["instead"];
		if (title || item.check !== undefined) {
			const { check, remote, problem } = readCheck(item, cwd);
			if (!title || title === outcome.title) return void refused.push(`"${id}" isn't offered: say in new words what would be true instead, so the user sees what changes.`);
			if (!check) return void refused.push(`"${id}" isn't offered. This command can't prove the change: ${problem}.`);
			instead = { title, check, remote };
		}
		const label = instead ? `Change: ${outcome.title} → ${instead.title}` : `Take out: ${outcome.title}`;
		this.offers.set(outcome.id, { label, outcome, revision: outcome.revision, ...(instead ? { instead } : {}) });
		notes.push(`"${id}" changes only if the user picks it. Ask them a single-choice question with an option labelled exactly "${label}", nothing else in that label and not preselected or recommended, beside one that keeps it as it is.`);
	}

	/** Its first check that isn't settled, or `passed`. */
	private stands(outcome: Outcome, look: Look): { state: WireOutcome["state"]; reason?: FollowReason; check?: Check } {
		const all = outcome.checks.map(check => {
			const record = this.records.get(keyOf(check));
			const stands = standing(record?.latest, look, outcome.remote);
			// The user changed what it asks for, and a pass from before that was about something else. A failure still stands.
			const early = stands.state === "passed" && outcome.provenAfter !== undefined && record!.place <= outcome.provenAfter;
			return { check, ...(early ? ({ state: "open", reason: "not_run" } as const) : stands) };
		});
		if (all.length === 0) return outcome.blocked ? { state: "blocked" } : { state: "open", reason: "not_run" };
		const worst = all.find(({ state }) => state === "failed") ?? all.find(({ state }) => state === "open");
		if (!worst) return { state: "passed" };
		return outcome.blocked ? { state: "blocked", check: worst.check } : worst;
	}

	private gaps(look: Look): Gap[] {
		// Without a look at the files no result could ever count.
		if (!look.files) return [];
		if (!this.planned) return [{ signature: "no_plan", text: "" }];
		const gaps: Gap[] = [];
		if (this.unsettled) gaps.push({ signature: `answer ${this.answers}`, text: UNSETTLED });
		const settled = this.outcomes.filter(outcome => this.stands(outcome, look).state === "passed").length;
		for (const outcome of this.outcomes) {
			const { state, reason, check } = this.stands(outcome, look);
			if (state !== "failed" && state !== "open") continue;
			if (!check) {
				gaps.push({ signature: `no_check ${outcome.id}`, text: `${outcome.title.replace(/[.:]+$/, "")}: it has no check yet, because the command you gave can't prove it. List it again under "${outcome.id}" with one that exits 0 only when it's true, or mark it blocked.` });
				continue;
			}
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
			const command = check || outcome.checks[0] ? `\`${(check ?? outcome.checks[0]!).command}\`` : "no check that can prove it yet";
			if (state === "blocked") return `- ${outcome.id}: blocked. ${outcome.blocked!.reason}`;
			if (state === "open") return `- ${outcome.id}: open (${reason!.replaceAll("_", " ")}), ${command}`;
			return `- ${outcome.id}: ${state}, ${command}`;
		});
		return [...(this.unsettled ? [UNSETTLED] : []), "Where it stands:", ...lines, "Run each open check exactly as listed, as its own command, after your last edit. Earlier runs of a check you've only just listed don't count."].join("\n");
	}
}

// --- What the agent reads

export const TOOL_DESCRIPTION = [
	"Keep the list of what has to be true before this followed task is done, each with the command that proves it.",
	"Pied Pager reads the results of those commands itself, so never report a result here.",
	"Call it once you understand the task, whenever the list changes, after every answer from the user, and with no arguments to see where everything stands.",
].join(" ");

/** The words for each argument, shared by both agents' schemas. */
export const TOOL_ARGUMENTS = {
	outcomes: "Outcomes to add, or to change by id",
	id: "Short and stable, such as \"old-files\"",
	outcome: "What is true once it's done, in plain words for the user, such as \"Older files still import\". It shows on their phone: no commands, paths or secrets.",
	check: "The exact command that exits 0 only when this is true. One plain command: no pipe, `;`, `||` or `&`. It counts only when you run it as written, on its own.",
	remote: `The check is about something remote, such as a pull request's CI, so it counts only for work that is pushed. For CI use \`gh pr checks\`, without a number, on the pull request's own branch. A lookup such as \`gh pr view --json state\` succeeds whatever it finds, so compare what it says. For a merge that takes the commit too, since a branch name can have an older merged pull request: \`${MERGED_CHECK}\`.`,
	blocked: "Outcomes you can't get past with what you're allowed to do",
	reason: "What stops you, and what you tried",
	needs: "The least the user would have to do, in one plain sentence. It shows on their phone.",
	offer: "Outcomes the user may want taken out or changed. Nothing changes yet: you get the exact option to put in your question to them, and only their picking it changes the list. Leave `outcome` and `check` out to offer taking it out.",
	instead: "What would be true instead, in plain words for the user",
	insteadCheck: "The command that proves the changed outcome; it has to run after the user's answer",
	unchanged: "True when you've read the user's answer and it changes nothing on the list",
} as const;

export const OPENING = [
	"Pied Pager's Follow through is on for this task. The user has stepped away and wants the outcome they asked for, without being asked to say \"go on\".",
	`1. Work out what done means from the request, the project's own instructions, the code you change, its tests, build scripts and CI configuration. List each required outcome with \`${FOLLOW_TOOL}\`: the behaviour that was asked for, what must keep working, and every check the project requires. If the project has no tests, exercise the behaviour with a small regression test or script that exits non-zero when it's wrong.`,
	"2. Run each check exactly as you listed it, as its own command. Any change to the files puts earlier results out of date, so finish editing and then run them.",
	"3. When a check fails, find the cause, fix it and run it again. Try something different each time. Never weaken a check, shrink the task or leave a failure out.",
	"4. Ask the user only for a decision that is really theirs, and bring the list up to date after each answer. If something is out of reach, mark that outcome blocked and finish the rest.",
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
