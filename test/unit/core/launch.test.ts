import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { findOnPath, LAUNCH_ENV, launchIdOf, LaunchStore, openLaunches, TmuxHost, tmuxOpenArgs, windowName } from "../../../core/launch";
import { PROJECT_KEEP_MS, PROJECTS_MAX, projectId, ProjectStore, wireProject } from "../../../core/projects";
import { parseEnd, parseLaunch } from "../../../core/prompts";
import { endSigningString, launchSigningString } from "../../../core/protocol";
import { HostState } from "../../../core/state";
import { tempHome, testState } from "../../helpers";

function folderIn(parent: string, name: string): string {
	const folder = path.join(parent, name);
	fs.mkdirSync(folder, { recursive: true });
	return folder;
}

describe("the folders a device can start in", () => {
	test("remembers a folder per path, the latest used first, with the agents that ran there", () => {
		const home = tempHome();
		let now = Date.parse("2026-12-01T10:00:00Z");
		const store = new ProjectStore(home, () => now);
		const api = folderIn(home, "work/shop-api");
		const site = folderIn(home, "work/site");
		store.record(api, "omp");
		now += 60_000;
		store.record(site, "pi");
		now += 60_000;
		store.record(api, "pi");
		expect(store.list()).toEqual([
			{ path: api, name: "shop-api", agents: ["pi", "omp"], lastAgent: "pi", lastUsedAt: "2026-12-01T10:02:00.000Z" },
			{ path: site, name: "site", agents: ["pi"], lastAgent: "pi", lastUsedAt: "2026-12-01T10:01:00.000Z" },
		]);
		expect(fs.statSync(path.join(home, "projects.json")).mode & 0o777).toBe(0o600);
		// A relative path names nothing.
		store.record("work/elsewhere", "omp");
		expect(store.list()).toHaveLength(2);
	});

	test("a device hears a name and an id, never the path", () => {
		const home = tempHome();
		const folder = folderIn(home, "clients/acme/shop-api");
		const store = new ProjectStore(home);
		store.record(folder, "omp");
		const wire = wireProject(store.list()[0]!);
		expect(wire).toEqual({ projectId: projectId(folder), name: "shop-api", agents: ["omp"], lastAgent: "omp", lastUsedAt: expect.any(String) });
		expect(wire.projectId).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(JSON.stringify(wire)).not.toContain("acme");
		// The id is the folder's own: the same every time, another for another folder.
		expect(projectId(folder)).toBe(projectId(folder));
		expect(projectId(`${folder}2`)).not.toBe(projectId(folder));
		expect(store.find(wire.projectId)?.path).toBe(folder);
		expect(store.find(projectId("/somewhere/else"))).toBeUndefined();
	});

	test("forgets folders after 90 days, past 50, when they're gone, and when told to", () => {
		const home = tempHome();
		let now = Date.parse("2026-06-01T10:00:00Z");
		const store = new ProjectStore(home, () => now);
		const old = folderIn(home, "old");
		store.record(old, "omp");
		now += PROJECT_KEEP_MS + 1;
		expect(store.list()).toEqual([]);

		for (let index = 0; index < PROJECTS_MAX + 3; index++) {
			now += 1000;
			store.record(folderIn(home, `p${index}`), "omp");
		}
		const listed = store.list();
		expect(listed).toHaveLength(PROJECTS_MAX);
		expect(listed[0]!.name).toBe(`p${PROJECTS_MAX + 2}`);
		expect(listed.some(project => project.name === "p0")).toBe(false);

		fs.rmSync(path.join(home, "p10"), { recursive: true });
		expect(store.list().some(project => project.name === "p10")).toBe(false);

		// By name in any case, or by full path.
		expect(store.forget("P20").map(project => project.name)).toEqual(["p20"]);
		expect(store.forget(path.join(home, "p21")).map(project => project.name)).toEqual(["p21"]);
		expect(store.forget("nope")).toEqual([]);
		expect(store.forget("  ")).toEqual([]);
		expect(store.list().some(project => project.name === "p20" || project.name === "p21")).toBe(false);
	});

	test("a damaged file is an empty list, and an odd entry is skipped", () => {
		const home = tempHome();
		const folder = folderIn(home, "ok");
		fs.writeFileSync(path.join(home, "projects.json"), "{nope");
		expect(new ProjectStore(home).list()).toEqual([]);
		fs.writeFileSync(
			path.join(home, "projects.json"),
			JSON.stringify({
				projects: [
					{ path: "relative", name: "x", agents: ["omp"], lastAgent: "omp", lastUsedAt: new Date().toISOString() },
					{ path: folder, name: "ok", agents: ["bash"], lastAgent: "omp", lastUsedAt: new Date().toISOString() },
					{ path: folder, name: "ok", agents: ["omp"], lastAgent: "omp", lastUsedAt: new Date().toISOString() },
					null,
				],
			}),
		);
		expect(new ProjectStore(home).list().map(project => project.name)).toEqual(["ok"]);
	});
});

describe("the window a session starts in", () => {
	test("tmux gets every word as its own argument, and none of them is the prompt", () => {
		const args = tmuxOpenArgs("pied-pager", {
			name: "pp-shop-api-1a2b",
			cwd: "/Users/me/work/shop api; rm -rf ~",
			command: ["/opt/bin/omp"],
			env: { [LAUNCH_ENV]: "launch-id-123456789012" },
		});
		expect(args).toEqual([
			"-L",
			"pied-pager",
			"new-session",
			"-d",
			"-s",
			"pp-shop-api-1a2b",
			"-c",
			"/Users/me/work/shop api; rm -rf ~",
			"-x",
			"160",
			"-y",
			"48",
			"env",
			"PIED_PAGER_LAUNCH=launch-id-123456789012",
			"/opt/bin/omp",
		]);
		// The command is more than one argument, so tmux runs it itself and no shell reads the folder's name.
		expect(args.slice(args.indexOf("env")).length).toBeGreaterThan(1);
	});

	test("names windows after the folder, in characters tmux takes", () => {
		expect(windowName("shop-api", () => "1a2b")).toBe("pp-shop-api-1a2b");
		expect(windowName("My Project: v2.0!", () => "1a2b")).toBe("pp-My-Project-v2-0-1a2b");
		expect(windowName("日本語", () => "1a2b")).toBe("pp-session-1a2b");
		expect(windowName("x".repeat(80), () => "1a2b")).toBe(`pp-${"x".repeat(24)}-1a2b`);
		expect(windowName("shop-api")).toMatch(/^pp-shop-api-[0-9a-f]{4}$/);
		expect(windowName("a")).not.toBe(windowName("a"));
	});

	test("finds the agent on PATH, unless config.json says how to start it", async () => {
		const bin = folderIn(tempHome(), "bin");
		fs.writeFileSync(path.join(bin, "omp"), "#!/bin/sh\n", { mode: 0o755 });
		fs.writeFileSync(path.join(bin, "pi"), "not executable", { mode: 0o644 });
		const env = { PATH: `/nonexistent${path.delimiter}${bin}` };
		expect(findOnPath("omp", env)).toBe(path.join(bin, "omp"));
		expect(findOnPath("pi", env)).toBeUndefined();
		expect(findOnPath("omp", {})).toBeUndefined();

		const state = await testState();
		const host = new TmuxHost(state, "pp-unit", () => env);
		expect(host.command("omp")).toEqual([path.join(bin, "omp")]);
		expect(host.command("pi")).toBeUndefined();
		// No tmux on that PATH: nothing can be held, and asking what's open is an empty list, not an error.
		expect(host.available()).toBe(false);
		expect(await host.names()).toEqual([]);
		await expect(host.open({ name: "pp-x-0000", cwd: bin, command: ["true"], env: {} })).rejects.toThrow("tmux isn't installed");
		expect(host.attach("pp-shop-api-1a2b")).toBe("tmux -L pp-unit attach -t pp-shop-api-1a2b");

		// `launchCommands` is read fresh, survives the config being rewritten, and bad entries are dropped.
		const file = path.join(state.home, "config.json");
		const config = JSON.parse(fs.readFileSync(file, "utf8"));
		fs.writeFileSync(file, JSON.stringify({ ...config, launchCommands: { pi: ["/opt/homebrew/bin/pi", "--thinking", "high"], omp: "omp --yolo" } }));
		expect(host.command("pi")).toEqual(["/opt/homebrew/bin/pi", "--thinking", "high"]);
		expect(host.command("omp")).toEqual([path.join(bin, "omp")]);
		const reopened = await HostState.open(state.home);
		reopened.updateConfig({ prompts: true });
		expect(JSON.parse(fs.readFileSync(file, "utf8")).launchCommands).toEqual({ pi: ["/opt/homebrew/bin/pi", "--thinking", "high"] });
	});

	test("a window knows it was started for a device only by a well-formed id", () => {
		expect(launchIdOf({ [LAUNCH_ENV]: "abcDEF123_-abcDEF123_-" })).toBe("abcDEF123_-abcDEF123_-");
		expect(launchIdOf({ [LAUNCH_ENV]: "short" })).toBeUndefined();
		expect(launchIdOf({ [LAUNCH_ENV]: "has spaces and $(things)" })).toBeUndefined();
		expect(launchIdOf({})).toBeUndefined();
	});

	test("remembers which windows a device started, without the prompt", async () => {
		const home = tempHome();
		let now = Date.parse("2026-12-01T10:00:00Z");
		const store = new LaunchStore(home, () => now);
		const record = { launchId: "l-1", name: "pp-shop-api-1a2b", deviceId: "d-1", device: "David's iPhone", project: "shop-api", agent: "omp" as const, at: new Date(now).toISOString() };
		store.add(record);
		store.add({ ...record, launchId: "l-2", name: "pp-site-3c4d", project: "site" });
		store.setSession("l-1", "s-1");
		expect(store.find("l-1")).toEqual({ ...record, sessionId: "s-1" });
		expect(fs.statSync(path.join(home, "launches.json")).mode & 0o777).toBe(0o600);
		// Only the ones whose window is still open count as open.
		expect((await openLaunches(store, { names: async () => ["pp-site-3c4d", "someone-elses"] })).map(open => open.launchId)).toEqual(["l-2"]);
		store.remove("l-2");
		expect(store.list().map(kept => kept.launchId)).toEqual(["l-1"]);
		now += 31 * 24 * 60 * 60 * 1000;
		store.prune([]);
		expect(store.list()).toEqual([]);
	});

	test("a window that is still open keeps its record past the keep time and the cap", () => {
		const home = tempHome();
		let now = Date.parse("2026-12-01T10:00:00Z");
		const store = new LaunchStore(home, () => now);
		const record = (index: number) => ({ launchId: `l-${index}`, name: `pp-site-${index}`, deviceId: "d-1", device: "David's iPhone", project: "site", agent: "omp" as const, at: new Date(now).toISOString() });
		store.add({ ...record(0), sessionId: "s-0", admitted: true });
		store.add(record(1));
		// A month on, the first window is still running; the second closed long ago.
		now += 31 * 24 * 60 * 60 * 1000;
		for (let index = 2; index < 210; index++) store.add(record(index));
		store.prune(["pp-site-0"]);
		const kept = store.list().map(one => one.launchId);
		expect(kept).toContain("l-0");
		expect(kept).not.toContain("l-1");
		// The latest 200 closed ones, and the open one on top of them.
		expect(kept).toHaveLength(201);
		expect(kept).not.toContain("l-9");
		expect(kept).toContain("l-209");
		expect(store.find("l-0")).toMatchObject({ sessionId: "s-0", admitted: true });
	});
});

describe("launch and end requests", () => {
	const launch = { projectId: "A".repeat(22), agent: "omp", text: "Run the tests", idempotencyKey: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", deviceId: "d-1", issuedAt: 1_800_000_000_000, signature: "sig" };

	test("a launch names a folder by id and one of the two agents, nothing else", () => {
		expect(parseLaunch(launch)).toEqual(launch as never);
		expect(parseLaunch({ ...launch, projectId: "/Users/me/work" })).toBeUndefined();
		expect(parseLaunch({ ...launch, projectId: "../../../etc/passwd/..aa" })).toBeUndefined();
		expect(parseLaunch({ ...launch, agent: "bash" })).toBeUndefined();
		expect(parseLaunch({ ...launch, text: 5 })).toBeUndefined();
		expect(parseLaunch({ ...launch, issuedAt: "now" })).toBeUndefined();
		expect(parseLaunch({ ...launch, signature: undefined })).toBeUndefined();
		expect(parseLaunch(null)).toBeUndefined();
		expect(parseEnd({ sessionId: "s-1", idempotencyKey: launch.idempotencyKey, deviceId: "d", issuedAt: 1, signature: "s" })).toBeDefined();
		expect(parseEnd({ sessionId: "s-1" })).toBeUndefined();
	});

	test("what the prompt key signs can't be mistaken for a prompt, a stop or another launch", () => {
		const base = { projectId: launch.projectId, agent: "omp" as const, idempotencyKey: "k-1", deviceId: "d-1", issuedAt: 1_800_000_000_000 };
		expect(launchSigningString(base, "ab".repeat(32))).toBe(`PP1-launch\n${launch.projectId}\nomp\nk-1\nd-1\n1800000000000\n${"ab".repeat(32)}`);
		expect(endSigningString({ sessionId: "s-1", idempotencyKey: "k-1", deviceId: "d-1", issuedAt: 1_800_000_000_000 })).toBe("PP1-end\ns-1\nk-1\nd-1\n1800000000000");
	});
});
