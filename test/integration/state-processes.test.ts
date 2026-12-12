import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { HostState } from "../../core/state";
import { tempHome } from "../helpers";

// Several agent windows share one Pied Pager home; this runs real processes against its file lock.
describe("host state across processes", () => {
	test("device changes from several processes at once are never lost", async () => {
		const home = tempHome();
		const script = path.join(import.meta.dir, "add-devices.ts");
		const procs = [0, 1, 2, 3].map(worker =>
			Bun.spawn([process.execPath, script, home, String(worker), "25"], { stdout: "ignore", stderr: "inherit" }),
		);
		expect(await Promise.all(procs.map(proc => proc.exited))).toEqual([0, 0, 0, 0]);
		expect((await HostState.open(home)).devices()).toHaveLength(100);
	});
});
