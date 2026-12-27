/**
 * Follow through: `/pager follow` sees one task to its outcome. The agent says what done means and how to show
 * it, and an agent that stops short is sent back to exactly what is missing, while that still helps.
 *
 * What counts as shown is in `delivery.ts`. This file compares the files and owns the task's life: the
 * adapters turn agent events into calls on {@link Follower}, and the {@link SessionTracker} reads only the
 * outcome ({@link finishFor}).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { uuidv7 } from "./crypto";
import { type CheckResult, type CheckRun, type Ending, Ledger, type Look, OPENING, type PlanInput } from "./delivery";
import type { FollowStep, WireFollow } from "./protocol";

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

/** Above this a file is told apart by its size and time instead of what's in it. */
const READ_LIMIT = 1024 * 1024;

/** What a file holds, as one short value. Empty when it isn't there. */
async function contentOf(file: string): Promise<string> {
	try {
		const stat = await fs.promises.lstat(file);
		if (stat.isSymbolicLink()) return await fs.promises.readlink(file);
		if (stat.size > READ_LIMIT) return `${stat.size}@${stat.mtimeMs}`;
		return createHash("sha256").update(await fs.promises.readFile(file)).digest("hex");
	} catch {
		return "";
	}
}

/** Files Git lists as changed or new, each with how and what it holds, so a further edit to one shows. */
export async function unsaved(top: string, options: SnapshotOptions = {}): Promise<Set<string> | undefined> {
	try {
		const deadline = Date.now() + (options.timeoutMs ?? COMPARE_TIMEOUT_MS);
		const listed = await runGit(options.git ?? "git", ["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"], top, {}, deadline);
		const found = new Set<string>();
		// One at a time: there can be thousands.
		for (const line of listed.split("\0").filter(Boolean)) {
			if (Date.now() > deadline) return undefined;
			found.add(`${line}\0${await contentOf(path.join(top, line.slice(3)))}`);
		}
		return found;
	} catch {
		return undefined;
	}
}

/**
 * The current commit, when it is the newest one of the current branch on a remote and nothing but `before`
 * (what was already lying around) is left out of it. Undefined otherwise. Another branch holding the commit
 * isn't enough: a pull request would still be at an older one. It asks only what this computer knows of the
 * remote, and never fetches.
 */
export async function pushedCommit(top: string, before: ReadonlySet<string> = new Set(), options: SnapshotOptions = {}): Promise<string | undefined> {
	const deadline = Date.now() + (options.timeoutMs ?? COMPARE_TIMEOUT_MS);
	const git = options.git ?? "git";
	try {
		const head = (await runGit(git, ["rev-parse", "HEAD"], top, {}, deadline)).trim();
		// Fails without a branch, which has no pull request either.
		const branch = (await runGit(git, ["symbolic-ref", "HEAD"], top, {}, deadline)).trim();
		const upstream = (await runGit(git, ["for-each-ref", "--format=%(upstream)", branch], top, {}, deadline)).trim();
		const there = (await runGit(git, ["for-each-ref", "--format=%(refname)", `--points-at=${head}`, "refs/remotes"], top, {}, deadline)).split("\n");
		if (!there.some(ref => ref !== "" && (ref === upstream || ref.replace(/^refs\/remotes\/[^/]+\//, "refs/heads/") === branch))) return undefined;
		const left = await unsaved(top, { git, timeoutMs: Math.max(1, deadline - Date.now()) });
		return left && [...left].every(line => before.has(line)) ? head : undefined;
	} catch {
		return undefined;
	}
}

// --- The outcome

/** Move `step` to the end: only its latest position counts. */
export function withStep(steps: readonly FollowStep[], step: FollowStep): FollowStep[] {
	return [...steps.filter(other => other !== step), step];
}

/** A task left open by a window that closed, crashed or moved on. It never resumes. */
export function closedFollow(follow: WireFollow | undefined, at: string): WireFollow | undefined {
	if (follow?.state !== "following") return follow;
	// Whatever was still being checked never came to a result here.
	const outcomes = follow.outcomes?.map(outcome => (outcome.state === "running" ? { ...outcome, state: "open" as const, reason: "interrupted" as const } : outcome));
	return { ...follow, state: "unconfirmed", reason: "window_closed", at, ...(outcomes ? { outcomes } : {}) };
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

// --- Where it can start

export interface FollowTarget {
	/** The folder the agent works in. */
	folder: string;
	/** The top of its Git work tree. */
	top: string;
}

export type TargetProblem = "no_git" | "nested" | "unreadable";

/** Whether the files around `folder` can be compared. */
export async function followTarget(folder: string, options: SnapshotOptions = {}): Promise<FollowTarget | TargetProblem> {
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
	/** The agent is about to be sent back to work. */
	onReminder?: () => void;
	snapshot?: (top: string) => Promise<Snapshot | undefined>;
	unsaved?: (top: string) => Promise<Set<string> | undefined>;
	pushed?: (top: string, before: ReadonlySet<string> | undefined) => Promise<string | undefined>;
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
	ledger: Ledger;
	/** The task's own prompt hasn't shown up in the transcript yet. */
	expectsPrompt: boolean;
	/** Something since the start rules out sending the agent back for good. */
	handsOff: boolean;
	stopped: boolean;
	runs: Map<string, { key: string; run: CheckRun }>;
	/** Background jobs, by id, and the check each one is. */
	jobs: Map<string, { key: string; run: CheckRun }>;
	/** Questions answered so far, by call. */
	answers: Set<string>;
	/** Checks that came to a result before. */
	resulted: Set<string>;
	/** The agent was sent back, and hasn't come to a stop since. */
	sentBack: boolean;
	ending?: Ending;
	/** The work when last looked at. */
	look: Look;
	/** The files when last readable. */
	files?: string;
	/** What Git listed as changed when the task began. */
	before: Promise<Set<string> | undefined>;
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

	constructor(private readonly options: FollowerOptions) {
		this.now = options.now ?? Date.now;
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

	/** The agent called the tool that keeps the list. Returns what it reads back. */
	async plan(input: PlanInput, cwd: string): Promise<string> {
		const task = this.task;
		if (!task) return "Nothing is being followed right now, so there is no list to keep. Carry on as usual.";
		await this.sample(task);
		const reply = task.ledger.plan(input, cwd, task.look);
		// A first outcome about the remote needs a look there.
		if (task.ledger.remote && !task.look.pushed) await this.sample(task);
		this.publish(task);
		return reply;
	}

	/** A bash call is about to run. Resolves once the files as they were are known. */
	async commandStarted(id: string, command: string, cwd: string): Promise<void> {
		const task = this.task;
		const key = task?.runs.has(id) ? undefined : task?.ledger.match(command, cwd);
		if (!task || key === undefined) return;
		const run = task.ledger.started(key);
		task.runs.set(id, { key, run });
		// Set before looking at the files: an answer that lands meanwhile came after the start.
		task.wire.afterAnswer = task.wire.steps.includes("answered");
		this.publish(task);
		const { files, pushed } = await this.sample(task);
		run.before = files;
		run.pushed = pushed;
	}

	/** A call's result came. Only the first one for a check counts. */
	async commandEnded(id: string, result: CheckResult | { jobId: string }): Promise<void> {
		const task = this.task;
		const started = task?.runs.get(id);
		if (!task || !started || started.run.reading) return;
		if ("jobId" in result) task.jobs.set(result.jobId, started);
		else await this.finish(task, started, result);
	}

	/** A background job ended. */
	async jobEnded(jobId: string, result: CheckResult): Promise<void> {
		const task = this.task;
		const started = task?.jobs.get(jobId);
		if (task && started && !started.run.reading) await this.finish(task, started, result);
	}

	/** The agent starts a new message: what the user answered before it has reached the agent. */
	messaging(): void {
		this.task?.ledger.heard();
	}

	/** The agent asks the user something, with these options to pick from. */
	asked(id: string, options: readonly string[]): void {
		this.task?.ledger.asked(id, options);
	}

	/** The question closed without an answer of the user's: cancelled, failed or timed out. */
	unanswered(id: string): void {
		this.task?.ledger.unanswered(id);
	}

	/** The user answered one of the agent's questions, picking these options. Not a new prompt: the agent asked. */
	async answered(id: string, picked: readonly string[] = []): Promise<void> {
		const task = this.task;
		if (!task || task.answers.has(id)) return;
		// Claimed at once, so the same answer delivered again changes nothing.
		task.answers.add(id);
		// Edits from before the answer come before it.
		await this.sample(task);
		task.wire.afterAnswer = false;
		task.ledger.answered(id, picked);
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
		if (idle) this.record(task);
	}

	/** The agent is about to stop. Returns what to send it back to work with, if anything. */
	async stopping(context: StopContext): Promise<string | undefined> {
		const task = this.task;
		if (!task) return undefined;
		task.sentBack = false;
		task.ending = undefined;
		await this.sample(task);
		if (this.task !== task || task.stopped || task.handsOff || context.continues || context.otherOwner || context.errored || !this.options.plus()) return undefined;
		const next = task.ledger.next(task.look);
		if (next.action === "settle") {
			task.ending = next.ending;
			return undefined;
		}
		// Saved before the agent hears it: a crash from here on must not send it back twice.
		if (!this.step(task, "reminded")) {
			task.handsOff = true;
			return undefined;
		}
		task.sentBack = true;
		this.options.onReminder?.();
		return next.text;
	}

	/** The run settled. Records the outcome, unless the agent carries on. False when a new run overtook it. */
	async settled(context: { aborted: boolean; continues: boolean }): Promise<boolean> {
		const task = this.task;
		if (!task) return true;
		const run = this.run;
		if (context.aborted) task.stopped = true;
		if (!task.stopped && context.continues) return true;
		if (!task.stopped) await this.sample(task);
		if (this.run !== run) return false;
		if (this.task !== task) return true;
		// Sent back, and the agent's host let it stop all the same: its own limit is reached.
		if (task.sentBack) task.ending = "budget";
		this.record(task);
		return true;
	}

	// --- inside

	private begin(target: FollowTarget, expectsPrompt: boolean): Task {
		const wire: WireFollow = { followId: uuidv7(), state: "following", steps: [], afterAnswer: false, at: this.at(), outcomes: [] };
		const before = (this.options.unsaved ?? unsaved)(target.top).catch(() => undefined);
		const task: Task = { target, wire, ledger: new Ledger(), expectsPrompt, handsOff: false, stopped: false, runs: new Map(), jobs: new Map(), answers: new Set(), resulted: new Set(), sentBack: false, look: {}, before, looking: before };
		this.task = task;
		this.options.session.setFollow({ ...wire });
		if (!expectsPrompt) void this.sample(task);
		return task;
	}

	private async finish(task: Task, { key, run }: { key: string; run: CheckRun }, result: CheckResult): Promise<void> {
		// Claimed at once, so a second delivery of the same result changes nothing.
		run.reading = result.reading;
		const { files } = await this.sample(task);
		task.ledger.ended(key, run, result, files);
		if (run.reading === "passed" || run.reading === "failed") {
			// Another check's first result is no rerun.
			const again = task.resulted.has(key);
			task.resulted.add(key);
			this.step(task, again ? "rechecked" : "checked");
		}
		else this.publish(task);
	}

	/** Look at the work, noting a change to the files since the last look. */
	private sample(task: Task): Promise<Look> {
		const looked = task.looking.then(async () => {
			const seen = await (this.options.snapshot ?? snapshot)(task.target.top).catch(() => undefined);
			// A repository the agent added inside this one hides its edits, so there's nothing to vouch for.
			const files = seen?.nested ? undefined : seen?.tree;
			const pushed = task.ledger.remote ? await (this.options.pushed ?? pushedCommit)(task.target.top, await task.before).catch(() => undefined) : undefined;
			const look: Look = { files, pushed };
			task.look = look;
			// Compared with the last readable look, so a moment Git couldn't read doesn't hide a change.
			const changed = files !== undefined && task.files !== undefined && files !== task.files;
			task.files = files ?? task.files;
			if (changed) this.step(task, "changed");
			return look;
		});
		task.looking = looked;
		return looked;
	}

	private step(task: Task, step: FollowStep): boolean {
		task.wire.steps = withStep(task.wire.steps, step);
		return this.publish(task);
	}

	private record(task: Task): void {
		const verdict = task.stopped ? ({ state: "unconfirmed", reason: "stopped" } as const) : task.ledger.verdict(task.look);
		task.wire = { ...task.wire, ...verdict, ...(task.ending && verdict.state !== "passed" && !task.stopped ? { ending: task.ending } : {}), at: this.at() };
		this.publish(task);
		this.task = undefined;
	}

	/** Tell the session, unless the task ended meanwhile. */
	private publish(task: Task): boolean {
		if (this.task !== task) return false;
		const { ledger, wire } = task;
		return this.options.session.setFollow(
			structuredClone({
				...wire,
				outcomes: ledger.wire(task.look, wire.state === "following"),
				...(ledger.continuations > 0 ? { continued: ledger.continuations } : {}),
			}),
		);
	}

	private at(): string {
		return new Date(this.now()).toISOString();
	}
}
