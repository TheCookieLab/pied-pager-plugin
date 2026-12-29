import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type CheckResult, MERGED_CHECK, OPENING, type Reading } from "../../../core/delivery";
import { closedFollow, finishFor, Follower, type FollowSession, followTarget, pushedCommit, type Snapshot, snapshot, unsaved, withStep } from "../../../core/follow";
import type { WireFollow } from "../../../core/protocol";

const made: string[] = [];
afterAll(() => {
	for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pied-pager-follow-")));
	made.push(dir);
	return dir;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
}

function repo(): string {
	const dir = folder();
	git(dir, "init", "-q");
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
	fs.writeFileSync(path.join(dir, "csv.js"), "one\n");
	fs.writeFileSync(path.join(dir, ".gitignore"), "ignored/\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "start");
	return dir;
}

/** A Git that waits before it does anything. */
function slowGit(seconds: number): string {
	const file = path.join(folder(), "git");
	fs.writeFileSync(file, `#!/bin/sh\nsleep ${seconds}\nexec git "$@"\n`, { mode: 0o755 });
	return file;
}

describe("the files as one value", () => {
	const tree = async (dir: string) => (await snapshot(dir))!.tree;

	test("edits, new files and modes change it; staging, commits and ignored files don't", async () => {
		const dir = repo();
		const start = await tree(dir);
		fs.mkdirSync(path.join(dir, "ignored"));
		fs.writeFileSync(path.join(dir, "ignored", "log.txt"), "x");
		expect(await tree(dir)).toBe(start);

		fs.writeFileSync(path.join(dir, "csv.js"), "two\n");
		const edited = await tree(dir);
		expect(edited).not.toBe(start);
		git(dir, "add", "-A");
		expect(await tree(dir)).toBe(edited);
		git(dir, "commit", "-qm", "edit");
		expect(await tree(dir)).toBe(edited);

		fs.writeFileSync(path.join(dir, "new.js"), "new\n");
		const added = await tree(dir);
		expect(added).not.toBe(edited);
		fs.chmodSync(path.join(dir, "csv.js"), 0o755);
		expect(await tree(dir)).not.toBe(added);
	});

	test("an edit of the same length in the moment the index was written is seen", async () => {
		const dir = repo();
		const start = await tree(dir);
		const file = path.join(dir, "csv.js");
		const { mtime } = fs.statSync(file);
		fs.writeFileSync(file, "two\n");
		fs.utimesSync(file, mtime, mtime);
		fs.utimesSync(path.join(dir, ".git", "index"), mtime, mtime);
		expect(await tree(dir)).not.toBe(start);
	});

	test("files Git was told to skip are compared all the same", async () => {
		for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
			const dir = repo();
			const start = await tree(dir);
			git(dir, "update-index", flag, "csv.js");
			expect(await tree(dir)).toBe(start);
			fs.writeFileSync(path.join(dir, "csv.js"), "a late edit\n");
			expect(git(dir, "status", "--porcelain")).toBe("");
			expect(await tree(dir)).not.toBe(start);
			// The repository keeps its own flag.
			expect(git(dir, "ls-files", "-v", "csv.js")).toMatch(/^[hS] csv\.js$/);
		}
	});

	test("a sparse checkout is compared by the files it has", async () => {
		for (const sparseIndex of [false, true]) {
			const dir = repo();
			for (const name of ["kept", "left"]) {
				fs.mkdirSync(path.join(dir, name));
				fs.writeFileSync(path.join(dir, name, "a.js"), "a\n");
			}
			git(dir, "add", "-A");
			git(dir, "commit", "-qm", "folders");
			const full = await tree(dir);
			git(dir, "sparse-checkout", "set", "--cone", ...(sparseIndex ? ["--sparse-index"] : []), "kept");
			expect(fs.existsSync(path.join(dir, "left"))).toBe(false);
			expect(await tree(dir)).toBe(full);
			fs.writeFileSync(path.join(dir, "kept", "a.js"), "b\n");
			expect(await tree(dir)).not.toBe(full);
		}
	});

	test("the repository's own index and objects stay as they were, and nothing is left behind", async () => {
		const dir = repo();
		fs.writeFileSync(path.join(dir, "csv.js"), "two\n");
		const index = fs.readFileSync(path.join(dir, ".git", "index"));
		const objects = git(dir, "count-objects");
		const left = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("pied-pager-files-")).length;
		const before = left();
		await tree(dir);
		expect(fs.readFileSync(path.join(dir, ".git", "index")).equals(index)).toBe(true);
		expect(git(dir, "count-objects")).toBe(objects);
		expect(left()).toBe(before);
	});

	test("a linked work tree and a repository without a commit can be read", async () => {
		const dir = repo();
		const linked = path.join(folder(), "linked");
		git(dir, "worktree", "add", "-q", linked);
		expect(await tree(linked)).toBe(await tree(dir));

		const fresh = folder();
		git(fresh, "init", "-q");
		fs.writeFileSync(path.join(fresh, "a"), "a");
		expect((await snapshot(fresh))?.tree).toMatch(/^[0-9a-f]{40}$/);
	});

	test("no Git, a slow Git and a folder outside one give nothing", async () => {
		const dir = repo();
		expect(await snapshot(dir, { git: "/nonexistent/git" })).toBeUndefined();
		const started = Date.now();
		expect(await snapshot(dir, { git: slowGit(5), timeoutMs: 150 })).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(2000);
		expect(await snapshot(folder())).toBeUndefined();
	});
});

describe("whether the work is pushed", () => {
	test("the branch on the remote has to be at the commit, with nothing new left out", async () => {
		const dir = repo();
		expect(await pushedCommit(dir)).toBeUndefined();
		const remote = path.join(folder(), "remote.git");
		git(dir, "init", "-q", "--bare", remote);
		git(dir, "remote", "add", "origin", remote);
		git(dir, "checkout", "-q", "-B", "work");
		const head = git(dir, "rev-parse", "HEAD");
		// On another branch, the pull request for this one is still without it.
		git(dir, "push", "-q", "origin", "HEAD:other");
		expect(await pushedCommit(dir)).toBeUndefined();
		git(dir, "push", "-q", "origin", "work");
		expect(await pushedCommit(dir)).toBe(head);

		// What was lying around before the task isn't the agent's to push.
		fs.writeFileSync(path.join(dir, "notes.txt"), "mine");
		expect(await pushedCommit(dir)).toBeUndefined();
		const before = await unsaved(dir);
		expect(await pushedCommit(dir, before)).toBe(head);
		// The agent's own edit to that file is.
		fs.writeFileSync(path.join(dir, "notes.txt"), "mine, and more");
		expect(await pushedCommit(dir, before)).toBeUndefined();
		fs.writeFileSync(path.join(dir, "notes.txt"), "mine");

		fs.writeFileSync(path.join(dir, "csv.js"), "two\n");
		git(dir, "commit", "-qam", "edit");
		expect(await pushedCommit(dir, before)).toBeUndefined();
		git(dir, "push", "-q", "origin", "HEAD:work");
		expect(await pushedCommit(dir, before)).toBe(git(dir, "rev-parse", "HEAD"));
		// A branch that goes by another name there counts through its upstream.
		git(dir, "checkout", "-q", "-b", "local-name");
		expect(await pushedCommit(dir, before)).toBeUndefined();
		git(dir, "branch", "-q", "--set-upstream-to=origin/work");
		expect(await pushedCommit(dir, before)).toBe(git(dir, "rev-parse", "HEAD"));
		git(dir, "checkout", "-q", "--detach");
		expect(await pushedCommit(dir, before)).toBeUndefined();
	});
});

describe("where it can start", () => {
	test("needs a Git work tree with no repository inside it, whatever the language", async () => {
		const dir = repo();
		fs.rmSync(path.join(dir, "package.json"));
		expect(await followTarget(dir)).toEqual({ folder: dir, top: dir });
		expect(await followTarget(folder())).toBe("no_git");

		const outer = repo();
		const inner = path.join(outer, "inner");
		fs.mkdirSync(inner);
		git(inner, "init", "-q");
		fs.writeFileSync(path.join(inner, "a"), "a");
		git(inner, "add", "-A");
		git(inner, "commit", "-qm", "inner");
		expect(await followTarget(outer)).toBe("nested");
	});

	test("a package below the top of its repository is compared as a whole", async () => {
		const dir = repo();
		const pkg = path.join(dir, "packages", "csv");
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ scripts: { test: "x" } }));
		expect(await followTarget(pkg)).toEqual({ folder: pkg, top: dir });
	});
});

describe("the outcome", () => {
	test("steps keep the latest position of each word", () => {
		expect(withStep(["answered", "changed", "checked"], "changed")).toEqual(["answered", "checked", "changed"]);
	});

	test("what a finish may say", () => {
		const at = "2026-12-22T09:00:00.000Z";
		const ran = Date.parse(at) - 1000;
		const wire = (state: WireFollow["state"], reason?: WireFollow["reason"]): WireFollow => ({ followId: "f", state, ...(reason ? { reason } : {}), steps: [], afterAnswer: false, at });
		expect(finishFor(undefined, ran)).toBe("ordinary");
		expect(finishFor(wire("following"), ran)).toBe("hold");
		expect(finishFor(wire("passed"), ran)).toBe("quiet");
		expect(finishFor(wire("unconfirmed", "stopped"), ran)).toBe("quiet");
		expect(finishFor(wire("failed"), ran)).toBe("neutral");
		expect(finishFor(wire("unconfirmed", "outdated"), ran)).toBe("neutral");
		// A run that began after the outcome isn't the one that was followed.
		expect(finishFor(wire("passed"), Date.parse(at) + 1)).toBe("ordinary");
		expect(closedFollow(wire("following"), at)).toEqual(wire("unconfirmed", "window_closed"));
		expect(closedFollow(wire("passed"), "later")).toEqual(wire("passed"));
		const checking = { ...wire("following"), outcomes: [{ title: "Tests pass", state: "passed" as const }, { title: "It builds", state: "running" as const }] };
		expect(closedFollow(checking, at)?.outcomes).toEqual([{ title: "Tests pass", state: "passed" }, { title: "It builds", state: "open", reason: "interrupted" }]);
	});
});

describe("one task", () => {
	const dir = folder();
	const CALM = { continues: false, otherOwner: false };

	function following(options: { running?: boolean; saves?: () => boolean; plus?: () => boolean } = {}) {
		const world: { files: string | undefined; pushed?: string; wire?: WireFollow; nested: boolean; reminders: number; history: string[] } = { files: "a", nested: false, reminders: 0, history: [] };
		const session: FollowSession = {
			follow: () => world.wire,
			setFollow: wire => {
				world.wire = wire;
				if (wire) world.history.push(wire.state);
				return options.saves?.() ?? true;
			},
		};
		const look = async (): Promise<Snapshot | undefined> => (world.files ? { tree: world.files, nested: world.nested } : undefined);
		const follower = new Follower({ session, plus: options.plus ?? (() => true), onReminder: () => world.reminders++, snapshot: look, unsaved: async () => new Set(), pushed: async () => world.pushed });
		follower.start({ folder: dir, top: dir }, options.running ?? false);
		let calls = 0;
		return {
			world,
			follower,
			/** The task's own prompt starts its run. */
			begin: async () => {
				const text = await follower.opening();
				follower.runStarted();
				follower.prompted();
				return text;
			},
			/** The agent lists what the task has to show. */
			list: (...checks: string[]) => follower.plan({ outcomes: checks.map((check, index) => ({ id: `o${index}`, outcome: `Outcome ${index}`, check })) }, dir),
			check: async (reading: Reading = "passed", command = "npm test", output = "") => {
				const id = `call-${++calls}`;
				await follower.commandStarted(id, command, dir);
				await follower.commandEnded(id, reading === "failed" ? { reading, code: 1, output } : { reading });
			},
		};
	}

	test("waits for the next prompt, opens it once, and a current pass is the outcome", async () => {
		const { world, follower, begin, check, list } = following();
		expect(world.wire).toBeUndefined();
		expect(await begin()).toBe(OPENING);
		await list("npm test");
		expect(await follower.opening()).toBeUndefined();
		expect(world.wire?.state).toBe("following");
		world.files = "b";
		await check();
		expect(await follower.stopping(CALM)).toBeUndefined();
		expect(await follower.settled({ aborted: false, continues: false })).toBe(true);
		expect(world.wire).toMatchObject({ state: "passed", steps: ["changed", "checked"], afterAnswer: false });
		expect(world.reminders).toBe(0);
		expect(follower.active).toBe(false);
	});

	test("a second check's first result is no rerun", async () => {
		const { world, begin, check, list } = following();
		await begin();
		await list("npm test", "npm run build");
		await check();
		await check("passed", "npm run build");
		expect(world.wire?.steps).toEqual(["checked"]);
		await check();
		expect(world.wire?.steps).toEqual(["checked", "rechecked"]);
	});

	test("a late edit sends the agent back, and the recheck settles it", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		await follower.answered("q");
		follower.messaging();
		await follower.plan({ unchanged: true }, dir);
		world.files = "b";
		await check();
		world.files = "c";
		expect(await follower.stopping(CALM)).toContain("`npm test` is out of date");
		await check();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "passed", steps: ["answered", "checked", "changed", "reminded", "rechecked"], afterAnswer: true });
		expect(world.wire).toMatchObject({ continued: 1, outcomes: [{ title: "Outcome 0", state: "passed" }] });
		expect(world.reminders).toBe(1);
	});

	const END = { aborted: false, continues: false };
	const alert = (wire: WireFollow | undefined) => finishFor(wire, 0);

	test("an answer the agent never takes up ends unconfirmed, with a banner", async () => {
		const ask = async (then: (f: Follower) => Promise<unknown>) => {
			const { world, follower, begin, check, list } = following();
			await begin();
			await list("npm test", "npm run build");
			await check();
			await check("passed", "npm run build");
			await follower.answered("q", ["Yes"]);
			follower.messaging();
			await then(follower);
			await follower.settled(END);
			return world;
		};
		const ignored = await ask(async f => {
			expect(await f.stopping(CALM)).toContain("answered a question");
			expect(await f.stopping(CALM)).toBeUndefined();
		});
		expect(ignored.wire).toMatchObject({ state: "unconfirmed", ending: "stalled", outcomes: [{ state: "passed" }, { state: "passed" }] });
		expect(ignored.wire?.reason).toBeUndefined();
		expect(alert(ignored.wire)).toBe("neutral");
		// The host refuses another turn.
		const declined = await ask(f => f.stopping(CALM));
		expect(declined.wire).toMatchObject({ state: "unconfirmed", ending: "budget" });
		expect(alert(declined.wire)).toBe("neutral");
		const settled = await ask(async f => {
			await f.plan({ unchanged: true }, dir);
			// The same answer delivered twice is one answer.
			await f.answered("q", ["Yes"]);
			expect(await f.stopping(CALM)).toBeUndefined();
		});
		expect(settled.wire?.state).toBe("passed");
		expect(alert(settled.wire)).toBe("quiet");
		const stopped = await ask(async f => f.stop(false));
		expect(stopped.wire?.reason).toBe("stopped");
		expect(alert(stopped.wire)).toBe("quiet");
	});

	test("a failure outlives an unrelated answer; a pick made for it takes it off", async () => {
		for (const picks of [false, true]) {
			const { world, follower, begin, check, list } = following();
			await begin();
			await list("npm test", "npm run build");
			await check();
			await check("failed", "npm run build", "boom");
			await follower.plan({ offer: [{ id: "o1" }] }, dir);
			follower.asked("q", ["Take out: Outcome 1", "Keep it"]);
			await follower.answered("q", [picks ? "Take out: Outcome 1" : "Keep it"]);
			follower.messaging();
			await follower.plan({ unchanged: true }, dir);
			await follower.settled(END);
			expect(world.wire?.state).toBe(picks ? "passed" : "failed");
			expect(alert(world.wire)).toBe(picks ? "quiet" : "neutral");
		}
	});

	test("a pull request lookup proves no merge, and the banner says something is open", async () => {
		const { world, follower, begin, check, list } = following();
		world.pushed = "c1";
		await begin();
		await list("npm test", "gh pr view --json state");
		await check();
		await check("passed", "gh pr view --json state");
		expect(await follower.stopping(CALM)).toContain("it has no check yet");
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled(END);
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "not_run", outcomes: [{ state: "passed" }, { state: "open" }] });
		expect(alert(world.wire)).toBe("neutral");
	});

	test("an older merged pull request on a reused branch name proves nothing about the commit pushed now", async () => {
		const dir = repo();
		const older = git(dir, "rev-parse", "HEAD");
		git(dir, "commit", "-q", "--allow-empty", "-m", "new work");
		const current = git(dir, "rev-parse", "HEAD");
		// Stands in for GitHub: the branch's pull request is merged, at the commit it's told.
		const bin = folder();
		fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\ncase "$*" in *headRefOid*) echo "MERGED $MERGED_AT" ;; *) echo MERGED ;; esac\n', { mode: 0o755 });
		// A startup file named by BASH_ENV could put the real one back in front.
		const reading = (command: string, at: string) => (spawnSync("bash", ["-c", command], { cwd: dir, env: { ...process.env, BASH_ENV: "", PATH: `${bin}:${process.env.PATH}`, MERGED_AT: at } }).status === 0 ? "passed" : "failed");
		const stateOnly = 'test "$(gh pr view --json state -q .state)" = MERGED';
		const ends = async (command: string, mergedAt: string) => {
			const { world, follower, begin, check, list } = following();
			world.pushed = current;
			await begin();
			await list("npm test", command);
			await check();
			await check(reading(command, mergedAt), command);
			while (await follower.stopping(CALM));
			await follower.settled(END);
			return [world.wire?.state, world.wire?.outcomes?.map(({ state }) => state), alert(world.wire)];
		};
		expect(reading(stateOnly, older)).toBe("passed");
		expect(await ends(stateOnly, older)).toEqual(["unconfirmed", ["passed", "open"], "neutral"]);
		expect(await ends(MERGED_CHECK, older)).toEqual(["failed", ["passed", "failed"], "neutral"]);
		expect(await ends(MERGED_CHECK, current)).toEqual(["passed", ["passed", "passed"], "quiet"]);
	});

	test("a repository added inside during the task leaves nothing to vouch for", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		world.nested = true;
		await check();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "compare_failed" });
		expect(world.reminders).toBe(0);
	});

	test("sent back with nothing to show for it, the task settles as stalled", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		await check();
		world.files = "b";
		expect(await follower.stopping(CALM)).toBeDefined();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "outdated", ending: "stalled", continued: 1 });
		expect(world.reminders).toBe(1);
	});

	test("two checks, a real failure, a repair and a late edit, over several turns", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("make test", "make build");
		await check("passed", "make test");
		await check("failed", "make build", "undefined symbol");
		expect(world.wire?.outcomes?.map(({ state }) => state)).toEqual(["passed", "failed"]);
		expect(await follower.stopping(CALM)).toContain("`make build` fails (exit 1)");
		world.files = "b";
		await check("passed", "make build");
		expect(world.wire?.outcomes?.[0]).toEqual({ title: "Outcome 0", state: "open", reason: "outdated" });
		expect(await follower.stopping(CALM)).toContain("`make test` is out of date");
		await check("passed", "make test");
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "passed", continued: 2 });
		expect(world.wire?.ending).toBeUndefined();
	});

	test("the same failure isn't chased twice", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		await check("failed", "npm test", "1 failed");
		expect(await follower.stopping(CALM)).toBeDefined();
		await check("failed", "npm test", "1 failed");
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "failed", ending: "stalled" });
	});

	test("an agent whose own limit lets it stop says the turns ran out", async () => {
		const { world, follower, begin } = following();
		await begin();
		expect(await follower.stopping(CALM)).toBeDefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "no_plan", ending: "budget" });
	});

	test("a pull request's CI counts only for what was pushed before it was asked", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("gh pr checks");
		await check("passed", "gh pr checks");
		expect(await follower.stopping(CALM)).toContain("not everything here is committed and pushed");
		world.pushed = "c1";
		expect(await follower.stopping(CALM)).toContain("out of date");
		await check("passed", "gh pr checks");
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire?.state).toBe("passed");
	});

	test("with nothing followed, the list says so", async () => {
		const { follower } = following();
		expect(await follower.plan({}, dir)).toContain("Nothing is being followed");
	});

	test("the latest check counts, even when it gave no result", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		await check();
		await check("timed_out");
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "timed_out", steps: ["checked"] });
	});

	test("a background check is matched by its job, once", async () => {
		const { world, follower, begin, list } = following();
		await begin();
		await list("npm test");
		await follower.commandStarted("c", "npm test", dir);
		await follower.commandEnded("c", { jobId: "j" });
		await follower.settled({ aborted: false, continues: true });
		expect(world.wire?.state).toBe("following");
		await follower.jobEnded("other", { reading: "failed" });
		await follower.jobEnded("j", { reading: "passed" });
		await follower.jobEnded("j", { reading: "failed" });
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "passed", steps: ["checked"] });
	});

	test("a call that isn't the check leaves it missing", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		await check("passed", "npm test | tail -5");
		expect(await follower.stopping(CALM)).toContain("`npm test` has no result yet");
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "not_run" });
	});

	test.each([
		["a new prompt", (f: Follower) => f.prompted(), CALM],
		["a refused permission", (f: Follower) => f.denied(), CALM],
		["a goal or loop", () => {}, { ...CALM, otherOwner: true }],
		["an error", () => {}, { ...CALM, errored: true }],
		["a job that carries on", () => {}, { ...CALM, continues: true }],
	] as const)("%s means no reminder", async (_name, happen, context) => {
		const { world, follower, begin, list } = following();
		await begin();
		await list("npm test");
		happen(follower);
		expect(await follower.stopping(context)).toBeUndefined();
		expect(world.reminders).toBe(0);
	});

	test("Plus ending or a reservation that can't be saved means no reminder", async () => {
		const lapsed = following({ plus: () => false });
		await lapsed.begin();
		expect(await lapsed.follower.stopping(CALM)).toBeUndefined();

		const full = following({ saves: () => false });
		await full.begin();
		expect(await full.follower.stopping(CALM)).toBeUndefined();
		expect(full.world.reminders).toBe(0);
	});

	test("an abort and a device's Stop both end it as stopped", async () => {
		const aborted = following();
		await aborted.begin();
		await aborted.follower.settled({ aborted: true, continues: false });
		expect(aborted.world.wire).toMatchObject({ state: "unconfirmed", reason: "stopped" });

		const device = following();
		await device.begin();
		device.follower.stop(false);
		expect(await device.follower.stopping(CALM)).toBeUndefined();
		await device.follower.settled({ aborted: false, continues: false });
		expect(device.world.wire?.reason).toBe("stopped");

		// Between runs, while a job goes on, nothing else would say so.
		const between = following();
		await between.begin();
		between.follower.stop(true);
		expect(between.world.wire?.reason).toBe("stopped");
	});

	test("joined mid-run, the prompt that started it isn't expected and the next one is new", async () => {
		const { world, follower } = following({ running: true });
		expect(world.wire?.state).toBe("following");
		expect(await follower.opening()).toBeUndefined();
		follower.prompted();
		expect(await follower.stopping(CALM)).toBeUndefined();
	});

	test("the next prompt clears an outcome, and a settled run that a new one overtook records nothing", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		await check();
		const settling = follower.settled({ aborted: false, continues: false });
		follower.runStarted();
		expect(await settling).toBe(false);
		expect(world.wire?.state).toBe("following");
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire?.state).toBe("passed");
		follower.prompted();
		expect(world.wire).toBeUndefined();
	});

	test("files that can't be read are unconfirmed, without a reminder", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		world.files = undefined;
		await check();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "compare_failed" });
	});

	test("off ends it without an outcome", async () => {
		const { world, follower, begin, list } = following();
		expect(follower.off()).toBe(true);
		expect(await begin()).toBeUndefined();
		expect(follower.off()).toBe(false);
		follower.start({ folder: dir, top: dir }, true);
		follower.off();
		expect(world.wire).toBeUndefined();
	});

	test("only these keys leave the computer", async () => {
		const { world, follower, begin, check, list } = following();
		await begin();
		await list("npm test");
		await check();
		world.files = "b";
		await follower.settled({ aborted: false, continues: false });
		expect(Object.keys(world.wire!).sort()).toEqual(["afterAnswer", "at", "followId", "outcomes", "reason", "state", "steps"]);
		expect(world.wire!.outcomes).toEqual([{ title: "Outcome 0", state: "open", reason: "outdated" }]);
		for (const kept of [dir, "npm"]) expect(JSON.stringify(world.wire)).not.toContain(kept);
	});
});
