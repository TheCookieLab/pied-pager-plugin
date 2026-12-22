import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type CheckRun, closedFollow, decide, finishFor, Follower, type FollowSession, followTarget, isCheck, OPENING, reminderText, type Snapshot, snapshot, standing, withStep } from "../../../core/follow";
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

describe("where it can start", () => {
	test("needs a real test script, a Git work tree and no repository inside it", async () => {
		const dir = repo();
		expect(await followTarget(dir)).toEqual({ folder: dir, top: dir });

		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
		expect(await followTarget(dir)).toBe("no_test");
		expect(await followTarget(folder())).toBe("no_test");

		const plain = folder();
		fs.writeFileSync(path.join(plain, "package.json"), JSON.stringify({ scripts: { test: "x" } }));
		expect(await followTarget(plain)).toBe("no_git");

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

describe("what counts as the check", () => {
	const dir = folder();
	fs.mkdirSync(path.join(dir, "sub dir"));
	fs.symlinkSync(dir, path.join(dir, "link"));

	test.each(["npm test", "npm t", "npm run test", " npm test ", "npm test 2>&1", `cd ${dir} && npm test`, "cd . && npm test 2>&1", "cd link && npm t", "cd 'sub dir/..' && npm test", 'cd "sub dir/.." && npm test'])("%s counts", command => {
		expect(isCheck(command, dir, dir)).toBe(true);
	});

	test.each([
		"npm test | tail -5",
		"npm test 2>&1 | tail -5",
		"npm test -- csv",
		"npm test --silent",
		"npm run test:unit",
		"npm run build",
		"FAIL=1 npm test",
		"npm test; true",
		"npm test || true",
		"npm test && git commit",
		"npm test &",
		"npm test > out.txt",
		"npm\ntest",
		"echo npm test",
		"cd $HOME && npm test",
		"cd 'sub dir' && npm test",
		"cd nowhere && npm test",
		"cd .; npm test",
		"yarn test",
	])("%s doesn't", command => {
		expect(isCheck(command, dir, dir)).toBe(false);
	});

	test("the same command somewhere else doesn't", () => {
		expect(isCheck("npm test", path.join(dir, "sub dir"), dir)).toBe(false);
	});
});

describe("deciding", () => {
	const pass: CheckRun = { before: "a", after: "a", reading: "passed" };
	const base = { stopped: false, continues: false, check: pass, files: "a", mayRemind: true };

	test("a result stands only while all three looks at the files agree", () => {
		expect(standing(pass, "a")).toEqual({ state: "passed" });
		expect(standing({ ...pass, reading: "failed" }, "a")).toEqual({ state: "failed" });
		expect(standing(pass, "b")).toEqual({ state: "unconfirmed", reason: "outdated" });
		expect(standing({ ...pass, after: "b" }, "b")).toEqual({ state: "unconfirmed", reason: "changed_during" });
		expect(standing({ ...pass, before: undefined }, "a")).toEqual({ state: "unconfirmed", reason: "compare_failed" });
		expect(standing(pass, undefined)).toEqual({ state: "unconfirmed", reason: "compare_failed" });
		expect(standing({ before: "a", after: "a", reading: "timed_out" }, "a")).toEqual({ state: "unconfirmed", reason: "timed_out" });
		expect(standing({ before: "a" }, "a")).toEqual({ state: "unconfirmed", reason: "interrupted" });
		expect(standing(undefined, "a")).toEqual({ state: "unconfirmed", reason: "not_run" });
	});

	test("stop, then carrying on, then the result, then the reminder", () => {
		expect(decide({ ...base, stopped: true, continues: true })).toEqual({ action: "record", state: "unconfirmed", reason: "stopped" });
		expect(decide({ ...base, continues: true, files: "b" })).toEqual({ action: "wait" });
		expect(decide(base)).toEqual({ action: "record", state: "passed" });
		expect(decide({ ...base, check: { ...pass, reading: "failed" } })).toEqual({ action: "record", state: "failed" });
		expect(decide({ ...base, files: "b" })).toEqual({ action: "remind", reason: "outdated" });
		expect(decide({ ...base, check: { ...pass, reading: "failed" }, files: "b" })).toEqual({ action: "remind", reason: "outdated" });
		expect(decide({ ...base, check: undefined })).toEqual({ action: "remind", reason: "not_run" });
		expect(decide({ ...base, files: "b", mayRemind: false })).toEqual({ action: "record", state: "unconfirmed", reason: "outdated" });
		expect(decide({ ...base, files: undefined })).toEqual({ action: "record", state: "unconfirmed", reason: "compare_failed" });
	});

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
	});
});

describe("one task", () => {
	const dir = folder();
	const CALM = { continues: false, otherOwner: false };

	function following(options: { running?: boolean; saves?: () => boolean; plus?: () => boolean } = {}) {
		const world: { files: string | undefined; wire?: WireFollow; nested: boolean; reminders: number; history: string[] } = { files: "a", nested: false, reminders: 0, history: [] };
		const session: FollowSession = {
			follow: () => world.wire,
			setFollow: wire => {
				world.wire = wire;
				if (wire) world.history.push(wire.state);
				return options.saves?.() ?? true;
			},
		};
		const look = async (): Promise<Snapshot | undefined> => (world.files ? { tree: world.files, nested: world.nested } : undefined);
		const follower = new Follower({ session, plus: options.plus ?? (() => true), onReminder: () => world.reminders++, snapshot: look });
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
			check: async (reading: "passed" | "failed" | "timed_out" | "interrupted" = "passed", command = "npm test") => {
				const id = `call-${++calls}`;
				await follower.commandStarted(id, command, dir);
				await follower.commandEnded(id, reading);
			},
		};
	}

	test("waits for the next prompt, opens it once, and a current pass is the outcome", async () => {
		const { world, follower, begin, check } = following();
		expect(world.wire).toBeUndefined();
		expect(await begin()).toBe(OPENING);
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

	test("a late edit gets one reminder, and the recheck settles it", async () => {
		const { world, follower, begin, check } = following();
		await begin();
		await follower.answered();
		world.files = "b";
		await check();
		world.files = "c";
		expect(await follower.stopping(CALM)).toBe(reminderText("outdated"));
		await check();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "passed", steps: ["answered", "checked", "changed", "reminded", "rechecked"], afterAnswer: true });
		expect(world.reminders).toBe(1);
	});

	test("a repository added inside during the task leaves nothing to vouch for", async () => {
		const { world, follower, begin, check } = following();
		await begin();
		world.nested = true;
		await check();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "compare_failed" });
		expect(world.reminders).toBe(0);
	});

	test("a second miss is recorded, not reminded", async () => {
		const { world, follower, begin, check } = following();
		await begin();
		await check();
		world.files = "b";
		expect(await follower.stopping(CALM)).toBeDefined();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "outdated" });
		expect(world.reminders).toBe(1);
	});

	test("a current failure is never reminded", async () => {
		const { world, follower, begin, check } = following();
		await begin();
		await check("failed");
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "failed", steps: ["checked"] });
	});

	test("the latest check counts, even when it gave no result", async () => {
		const { world, follower, begin, check } = following();
		await begin();
		await check();
		await check("timed_out");
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "timed_out", steps: ["checked"] });
	});

	test("a background check is matched by its job, once", async () => {
		const { world, follower, begin } = following();
		await begin();
		await follower.commandStarted("c", "npm test", dir);
		await follower.commandEnded("c", { jobId: "j" });
		await follower.settled({ aborted: false, continues: true });
		expect(world.wire?.state).toBe("following");
		await follower.jobEnded("other", "failed");
		await follower.jobEnded("j", "passed");
		await follower.jobEnded("j", "failed");
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "passed", steps: ["checked"] });
	});

	test("a call that isn't the check leaves it missing", async () => {
		const { world, follower, begin, check } = following();
		await begin();
		await check("passed", "npm test | tail -5");
		expect(await follower.stopping(CALM)).toBe(reminderText("not_run"));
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
		const { world, follower, begin } = following();
		await begin();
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
		const { world, follower, begin, check } = following();
		await begin();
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
		const { world, follower, begin, check } = following();
		await begin();
		world.files = undefined;
		await check();
		expect(await follower.stopping(CALM)).toBeUndefined();
		await follower.settled({ aborted: false, continues: false });
		expect(world.wire).toMatchObject({ state: "unconfirmed", reason: "compare_failed" });
	});

	test("off ends it without an outcome", async () => {
		const { world, follower, begin } = following();
		expect(follower.off()).toBe(true);
		expect(await begin()).toBeUndefined();
		expect(follower.off()).toBe(false);
		follower.start({ folder: dir, top: dir }, true);
		follower.off();
		expect(world.wire).toBeUndefined();
	});

	test("only these keys leave the computer", async () => {
		const { world, follower, begin, check } = following();
		await begin();
		await check();
		world.files = "b";
		await follower.settled({ aborted: false, continues: false });
		expect(Object.keys(world.wire!).sort()).toEqual(["afterAnswer", "at", "followId", "reason", "state", "steps"]);
		expect(JSON.stringify(world.wire)).not.toContain(dir);
	});
});
