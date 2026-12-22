/**
 * Follow through: `/pager follow` watches `npm test` for one task, so the last thing it said is about the
 * files as the agent leaves them. An agent that stops without a current result is reminded once.
 *
 * Every rule lives here. The adapters turn agent events into calls on {@link Follower}, and the
 * {@link SessionTracker} reads only the outcome ({@link finishFor}).
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { uuidv7 } from "./crypto";
import type { FollowReason, FollowState, FollowStep, WireFollow } from "./protocol";

// --- The files, as one value

/** Comparing the files may take this long before their state counts as unknown. */
export const COMPARE_TIMEOUT_MS = 5_000;

/** The files of a work tree at one moment. */
export interface Snapshot {
	/** Git's own hash of every file it doesn't ignore: equal hashes, equal files. */
	tree: string;
	/** Another repository sits inside this one. Git records only its commit, so edits in it go unseen. */
	nested: boolean;
}

export interface SnapshotOptions {
	timeoutMs?: number;
	/** The Git to run; tests stand in a slow or missing one. */
	git?: string;
}

/** Settings of the calling process that would point Git somewhere else. */
const GIT_REDIRECTS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];
/** No hooks, no file watcher, and nothing written beside the repository's own index. */
const GIT_QUIET = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "core.safecrlf=false", "-c", "core.sparseCheckout=false"];

function runGit(git: string, args: readonly string[], cwd: string, extra: Record<string, string>, deadline: number, input?: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
		for (const name of GIT_REDIRECTS) delete env[name];
		const left = deadline - Date.now();
		if (left <= 0) return reject(new Error("Git took too long"));
		// Its own process group, so a filter Git started stops with it.
		const child = spawn(git, [...GIT_QUIET, ...args], { cwd, env: { ...env, ...extra }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"], detached: true });
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {}
			reject(new Error("Git took too long"));
		}, left);
		child.stdout!.on("data", chunk => chunks.push(chunk));
		// Git may stop before reading it all; how it exits says so.
		child.stdin?.on("error", () => {}).end(input);
		child.on("error", error => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", code => {
			clearTimeout(timer);
			if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
			else reject(new Error(`Git exited with ${code}`));
		});
	});
}

/** The top of the Git work tree holding `folder`, or undefined outside one. */
export async function workTreeOf(folder: string, options: SnapshotOptions = {}): Promise<string | undefined> {
	try {
		const top = await runGit(options.git ?? "git", ["rev-parse", "--show-toplevel"], folder, {}, Date.now() + (options.timeoutMs ?? COMPARE_TIMEOUT_MS));
		return top.replace(/\r?\n$/, "") || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Hash the files under `top` through a private copy of the index, leaving the repository's own untouched.
 * Undefined when Git fails or runs out of time.
 */
export async function snapshot(top: string, options: SnapshotOptions = {}): Promise<Snapshot | undefined> {
	const deadline = Date.now() + (options.timeoutMs ?? COMPARE_TIMEOUT_MS);
	const git = options.git ?? "git";
	let dir: string | undefined;
	try {
		const [index, objects] = (await runGit(git, ["rev-parse", "--path-format=absolute", "--git-path", "index", "--git-path", "objects"], top, {}, deadline)).split(/\r?\n/);
		if (!index || !objects) return undefined;
		dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pied-pager-files-"));
		const env = {
			GIT_INDEX_FILE: path.join(dir, "index"),
			GIT_OBJECT_DIRECTORY: path.join(dir, "objects"),
			// Quoted, so a colon in the path doesn't split it.
			GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${objects.replace(/["\\]/g, "\\$&")}"`,
		};
		await fs.promises.mkdir(env.GIT_OBJECT_DIRECTORY);
		try {
			const { atimeMs, mtimeMs } = await fs.promises.stat(index);
			await fs.promises.copyFile(index, env.GIT_INDEX_FILE);
			// Git rereads files as new as the index itself. A copy dated now would hide an edit made in that same moment.
			await fs.promises.utimes(env.GIT_INDEX_FILE, atimeMs / 1000, Math.floor(mtimeMs) / 1000);
		} catch (error) {
			// A repository without a first `git add` has no index yet.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		// Files someone told Git to skip (`assume-unchanged`, `skip-worktree`) hide their edits from it. The copy
		// forgets that, except for files a sparse checkout left off the disk.
		const flagged = (await runGit(git, ["ls-files", "-v", "-z"], top, env, deadline)).split("\0").map(line => ({ tag: line.slice(0, 1), file: line.slice(2) }));
		const unhide = async (option: string, files: string[]) => {
			if (files.length > 0) await runGit(git, ["update-index", option, "-z", "--stdin"], top, env, deadline, `${files.join("\0")}\0`);
		};
		await unhide("--no-assume-unchanged", flagged.filter(({ tag }) => /[a-z]/.test(tag)).map(({ file }) => file));
		await unhide("--no-skip-worktree", flagged.filter(({ tag, file }) => /s/i.test(tag) && fs.existsSync(path.join(top, file))).map(({ file }) => file));
		await runGit(git, ["add", "-A"], top, env, deadline);
		const tree = (await runGit(git, ["write-tree"], top, env, deadline)).trim();
		const nested = /^160000 /m.test(await runGit(git, ["ls-files", "--stage"], top, env, deadline));
		return /^[0-9a-f]{40,64}$/.test(tree) ? { tree, nested } : undefined;
	} catch {
		return undefined;
	} finally {
		if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

// --- What counts as the check

/** The one command Follow through knows. */
export const CHECK = "npm test";

/** `cd` to one plain or quoted path; anything the shell would expand is left out. */
const CHECK_COMMAND = /^(?:cd[ \t]+(?:'([^'\n]+)'|"([^"$`\\\n]+)"|([^\s'"$`\\;&|<>(){}[\]*?!#]+))[ \t]*&&[ \t]*)?npm[ \t]+(?:test|t|run[ \t]+test)(?:[ \t]+2>&1)?$/;

function realFolder(folder: string): string | undefined {
	try {
		return fs.realpathSync(folder);
	} catch {
		return undefined;
	}
}

/** Whether `command`, run from `cwd`, is the plain check in `folder`: no pipe, no arguments, no other script. */
export function isCheck(command: string, cwd: string, folder: string): boolean {
	const match = CHECK_COMMAND.exec(command.trim());
	if (!match) return false;
	const quoted = match[1] ?? match[2];
	let target = quoted ?? match[3] ?? ".";
	if (quoted === undefined && /^~(\/|$)/.test(target)) target = path.join(os.homedir(), target.slice(1));
	const ran = realFolder(path.resolve(cwd, target));
	return ran !== undefined && ran === realFolder(folder);
}

/** What the agent's host said about a finished check. Anything it doesn't clearly say is no result. */
export type Reading = "passed" | "failed" | "timed_out" | "interrupted";

// --- Deciding

/** One run of the check. */
export interface CheckRun {
	/** The files when it started and when its result came; undefined when they couldn't be read. */
	before?: string;
	after?: string;
	/** Unset while it runs. */
	reading?: Reading;
}

/** What the latest check says about `files`. An older one never stands in for it. */
export function standing(check: CheckRun | undefined, files: string | undefined): { state: Exclude<FollowState, "following">; reason?: FollowReason } {
	const unconfirmed = (reason: FollowReason) => ({ state: "unconfirmed" as const, reason });
	if (!check) return unconfirmed("not_run");
	if (check.reading !== "passed" && check.reading !== "failed") return unconfirmed(check.reading ?? "interrupted");
	if (!check.before || !check.after || !files) return unconfirmed("compare_failed");
	if (check.before !== check.after) return unconfirmed("changed_during");
	if (check.after !== files) return unconfirmed("outdated");
	return { state: check.reading };
}

export interface StopFacts {
	/** The user aborted the run or pressed Stop. */
	stopped: boolean;
	/** The agent carries on by itself: a job, a queued message, an active goal or loop. */
	continues: boolean;
	check?: CheckRun;
	files?: string;
	/** A reminder is still allowed, and this is a moment one can be given. */
	mayRemind: boolean;
}

export type Decision = { action: "wait" } | { action: "remind"; reason: FollowReason } | { action: "record"; state: Exclude<FollowState, "following">; reason?: FollowReason };

/** What to do as the agent stops. The order is the rule. */
export function decide(facts: StopFacts): Decision {
	if (facts.stopped) return { action: "record", state: "unconfirmed", reason: "stopped" };
	if (facts.continues) return { action: "wait" };
	const found = standing(facts.check, facts.files);
	// Running the tests again can't help when the files can't be compared.
	if (found.state === "unconfirmed" && found.reason && found.reason !== "compare_failed" && facts.files && facts.mayRemind) return { action: "remind", reason: found.reason };
	return { action: "record", ...found };
}

/** Move `step` to the end: only its latest position counts. */
export function withStep(steps: readonly FollowStep[], step: FollowStep): FollowStep[] {
	return [...steps.filter(other => other !== step), step];
}

/** A task left open by a window that closed, crashed or moved on. It never resumes. */
export function closedFollow(follow: WireFollow | undefined, at: string): WireFollow | undefined {
	return follow?.state === "following" ? { ...follow, state: "unconfirmed", reason: "window_closed", at } : follow;
}

/**
 * What a settled run's banner does: `hold` while the task goes on, `quiet` for a pass or a stop, `neutral`
 * (never the agent's own words) for the rest, and `ordinary` when the run that began at `runAt` wasn't followed.
 */
export function finishFor(follow: WireFollow | undefined, runAt: number): "hold" | "quiet" | "neutral" | "ordinary" {
	if (!follow) return "ordinary";
	if (follow.state === "following") return "hold";
	if (Date.parse(follow.at) < runAt) return "ordinary";
	return follow.state === "passed" || follow.reason === "stopped" ? "quiet" : "neutral";
}

// --- What the agent reads

export const OPENING = `Pied Pager is following \`${CHECK}\` for this task. After your last edit, run \`${CHECK}\` as its own command, with no pipe and no extra arguments. If the user says not to, don't run it.`;

const MISSING: Partial<Record<FollowReason, string>> = {
	outdated: "Files changed after its last result, so that result is out of date.",
	changed_during: "Files changed while it ran, so that result is out of date.",
	timed_out: "Its last run timed out, so there is no result.",
	interrupted: "Its last run was cut off, so there is no result.",
};

export function reminderText(reason: FollowReason): string {
	return [
		`Pied Pager is following \`${CHECK}\` for this task. ${MISSING[reason] ?? "There is no result from it yet."}`,
		`Run \`${CHECK}\` once now as its own command, with no pipe and no extra arguments, then finish.`,
		"If the user asked you to stop before this, or it isn't permitted, don't run it.",
	].join(" ");
}

// --- Where it can start

export interface FollowTarget {
	/** The folder the check runs in. */
	folder: string;
	/** The top of its Git work tree. */
	top: string;
}

export type TargetProblem = "no_test" | "no_git" | "nested" | "unreadable";

/** Whether `folder` has the check and files that can be compared. */
export async function followTarget(folder: string, options: SnapshotOptions = {}): Promise<FollowTarget | TargetProblem> {
	let script: unknown;
	try {
		script = JSON.parse(await fs.promises.readFile(path.join(folder, "package.json"), "utf8"))?.scripts?.test;
	} catch {}
	// `npm init` writes a test script that only says there is none.
	if (typeof script !== "string" || !script.trim() || /no test specified/i.test(script)) return "no_test";
	const top = await workTreeOf(folder, options);
	if (!top) return "no_git";
	const files = await snapshot(top, options);
	if (!files) return "unreadable";
	return files.nested ? "nested" : { folder, top };
}

// --- One window's task

/** What the follower needs from the session it belongs to. */
export interface FollowSession {
	/** The session's outcome or running task, as devices see it. */
	follow(): WireFollow | undefined;
	/** Change it and save it. False when it couldn't be saved. */
	setFollow(follow: WireFollow | undefined): boolean;
}

export interface FollowerOptions {
	session: FollowSession;
	/** A paired device's Plus is live right now. */
	plus: () => boolean;
	/** A reminder is about to be given. */
	onReminder?: () => void;
	snapshot?: (top: string) => Promise<Snapshot | undefined>;
	now?: () => number;
}

/** The agent's situation as it stops. */
export interface StopContext {
	/** The agent carries on by itself. */
	continues: boolean;
	/** A goal or loop is active or paused, or the agent is in a mode this version doesn't know. */
	otherOwner: boolean;
	/** The last message ended in an error. */
	errored?: boolean;
}

interface Task {
	target: FollowTarget;
	wire: WireFollow;
	/** The task's own prompt hasn't shown up in the transcript yet. */
	expectsPrompt: boolean;
	/** Something since the start rules a reminder out for good. */
	handsOff: boolean;
	stopped: boolean;
	runs: Map<string, CheckRun>;
	/** Background jobs, by id, and the check each one is. */
	jobs: Map<string, CheckRun>;
	/** The check that started last. */
	latest?: CheckRun;
	/** The files when last looked at. */
	files?: string;
	/** Looks at the files happen one after the other. */
	looking: Promise<unknown>;
}

/** The task this window follows, from `/pager follow` to its outcome. */
export class Follower {
	/** Waiting for the next prompt. */
	private armed?: FollowTarget;
	private task?: Task;
	/** Counts runs, so a settled one that a new run overtook is dropped. */
	private run = 0;
	private readonly now: () => number;
	private readonly look: (top: string) => Promise<Snapshot | undefined>;

	constructor(private readonly options: FollowerOptions) {
		this.now = options.now ?? Date.now;
		this.look = options.snapshot ?? (top => snapshot(top));
	}

	/** Following a task that is under way. */
	get active(): boolean {
		return this.task !== undefined;
	}

	/** The folder being followed, or the one that will be from the next prompt on. */
	get folder(): string | undefined {
		return (this.task?.target ?? this.armed)?.folder;
	}

	/** Start with the run that is going, or with the next prompt. */
	start(target: FollowTarget, running: boolean): void {
		this.off();
		if (running) this.begin(target, false);
		else this.armed = target;
	}

	/** End it without an outcome. False when nothing was followed. */
	off(): boolean {
		const was = this.armed !== undefined || this.task !== undefined;
		this.armed = undefined;
		if (this.task) {
			this.task = undefined;
			this.options.session.setFollow(undefined);
		}
		return was;
	}

	/** The session ended or changed. Its record already says so. */
	forget(): void {
		this.armed = undefined;
		this.task = undefined;
	}

	/** A prompt is about to start a run. Returns what to tell the agent when it starts the task. */
	async opening(): Promise<string | undefined> {
		const target = this.armed;
		if (!target) return undefined;
		this.armed = undefined;
		await this.sample(this.begin(target, true));
		return OPENING;
	}

	/** The user's own words reached the agent, from the keyboard or a device. */
	prompted(): void {
		const task = this.task;
		if (!task) {
			// An outcome belongs to the run before this prompt.
			if (this.options.session.follow()) this.options.session.setFollow(undefined);
		} else if (task.expectsPrompt) {
			task.expectsPrompt = false;
		} else {
			task.handsOff = true;
		}
	}

	runStarted(): void {
		this.run++;
	}

	/** A bash call is about to run. Resolves once the files as they were are known. */
	async commandStarted(id: string, command: string, cwd: string): Promise<void> {
		const task = this.task;
		if (!task || task.runs.has(id) || !isCheck(command, cwd, task.target.folder)) return;
		const check: CheckRun = {};
		task.runs.set(id, check);
		task.latest = check;
		// Set before looking at the files: an answer that lands meanwhile came after the start.
		task.wire.afterAnswer = task.wire.steps.includes("answered");
		check.before = await this.sample(task);
	}

	/** A call's result came. Only the first one for a check counts. */
	async commandEnded(id: string, reading: Reading | { jobId: string }): Promise<void> {
		const task = this.task;
		const check = task?.runs.get(id);
		if (!task || !check || check.reading) return;
		if (typeof reading === "object") task.jobs.set(reading.jobId, check);
		else await this.finish(task, check, reading);
	}

	/** A background job ended. */
	async jobEnded(jobId: string, reading: Reading): Promise<void> {
		const task = this.task;
		const check = task?.jobs.get(jobId);
		if (task && check && !check.reading) await this.finish(task, check, reading);
	}

	/** The user answered one of the agent's questions. Not a new prompt: the agent asked. */
	async answered(): Promise<void> {
		const task = this.task;
		if (!task) return;
		// Edits from before the answer come before it.
		await this.sample(task);
		task.wire.afterAnswer = false;
		this.step(task, "answered");
	}

	/** The user refused the agent a permission. */
	denied(): void {
		if (this.task) this.task.handsOff = true;
	}

	/** A device pressed Stop. With no run going, nothing else will report it. */
	stop(idle: boolean): void {
		const task = this.task;
		if (!task) return;
		task.stopped = true;
		if (idle) this.record(task, "unconfirmed", "stopped");
	}

	/** The agent is about to stop. Returns the reminder to continue it with, at most once per task. */
	async stopping(context: StopContext): Promise<string | undefined> {
		const task = this.task;
		if (!task) return undefined;
		const files = await this.sample(task);
		if (this.task !== task) return undefined;
		const mayRemind = !task.wire.steps.includes("reminded") && !task.handsOff && !context.otherOwner && !context.errored && this.options.plus();
		const decision = decide({ stopped: task.stopped, continues: context.continues, check: task.latest, files, mayRemind });
		if (decision.action !== "remind") return undefined;
		// Saved before the agent hears it: a crash from here on must not remind twice.
		if (!this.step(task, "reminded")) {
			task.handsOff = true;
			return undefined;
		}
		this.options.onReminder?.();
		return reminderText(decision.reason);
	}

	/** The run settled. Records the outcome, unless the agent carries on. False when a new run overtook it. */
	async settled(context: { aborted: boolean; continues: boolean }): Promise<boolean> {
		const task = this.task;
		if (!task) return true;
		const run = this.run;
		if (context.aborted) task.stopped = true;
		const files = task.stopped || context.continues ? undefined : await this.sample(task);
		if (this.run !== run) return false;
		if (this.task !== task) return true;
		const decision = decide({ stopped: task.stopped, continues: context.continues, check: task.latest, files, mayRemind: false });
		if (decision.action === "record") this.record(task, decision.state, decision.reason);
		return true;
	}

	// --- inside

	private begin(target: FollowTarget, expectsPrompt: boolean): Task {
		const wire: WireFollow = { followId: uuidv7(), state: "following", steps: [], afterAnswer: false, at: this.at() };
		const task: Task = { target, wire, expectsPrompt, handsOff: false, stopped: false, runs: new Map(), jobs: new Map(), looking: Promise.resolve() };
		this.task = task;
		this.options.session.setFollow({ ...wire });
		if (!expectsPrompt) void this.sample(task);
		return task;
	}

	private async finish(task: Task, check: CheckRun, reading: Reading): Promise<void> {
		check.reading = reading;
		check.after = await this.sample(task);
		if (reading !== "passed" && reading !== "failed") return;
		const again = task.wire.steps.includes("checked");
		this.step(task, again ? "rechecked" : "checked");
	}

	/** Look at the files, noting a change since the last look. Undefined when they couldn't be read. */
	private sample(task: Task): Promise<string | undefined> {
		const looked = task.looking.then(async () => {
			const seen = await this.look(task.target.top).catch(() => undefined);
			// A repository the agent added inside this one hides its edits, so there's nothing to vouch for.
			const files = seen?.nested ? undefined : seen?.tree;
			if (files && task.files && files !== task.files) this.step(task, "changed");
			if (files) task.files = files;
			return files;
		});
		task.looking = looked;
		return looked;
	}

	private step(task: Task, step: FollowStep): boolean {
		task.wire.steps = withStep(task.wire.steps, step);
		return this.publish(task);
	}

	private record(task: Task, state: Exclude<FollowState, "following">, reason?: FollowReason): void {
		task.wire = { ...task.wire, state, ...(reason ? { reason } : {}), at: this.at() };
		this.publish(task);
		this.task = undefined;
	}

	/** Tell the session, unless the task ended meanwhile. */
	private publish(task: Task): boolean {
		return this.task === task && this.options.session.setFollow(structuredClone(task.wire));
	}

	private at(): string {
		return new Date(this.now()).toISOString();
	}
}
