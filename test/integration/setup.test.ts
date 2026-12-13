import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SCRIPT = path.resolve(import.meta.dir, "../../setup.sh");
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pp-setup-"));
afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

// Stand-ins for the omp and pi CLIs: they log their calls and fail on request.
fs.writeFileSync(
	path.join(bin, "omp"),
	`#!/bin/sh
echo "omp $*" >> "$LOG"
case "$2" in
	list) if [ -n "$LEGACY" ]; then printf '{\\n  "npm": [{ "name": "pied-pager-omp" }]\\n}\\n'; else echo '{"npm": []}'; fi ;;
	uninstall) [ -z "$UNINSTALL_FAIL" ] || { echo "npm uninstall failed for pied-pager-omp" >&2; exit 1; } ;;
	link) [ -z "$LINK_FAIL" ] || { echo "link broke" >&2; exit 1; } ;;
esac
`,
	{ mode: 0o755 },
);
fs.writeFileSync(path.join(bin, "pi"), `#!/bin/sh\necho "pi $*" >> "$LOG"\n[ -z "$PI_FAIL" ] || { echo "pi broke" >&2; exit 1; }\n`, { mode: 0o755 });

function setup(env: Record<string, string> = {}) {
	const log = path.join(bin, `log-${Math.random()}`);
	fs.writeFileSync(log, "");
	const run = Bun.spawnSync(["bash", SCRIPT], {
		// BASH_ENV would make bash read a startup file that can put the real omp ahead of the stand-ins.
		env: { ...process.env, BASH_ENV: "", ENV: "", PATH: `${bin}:${process.env.PATH}`, LOG: log, ...env },
	});
	return { code: run.exitCode, out: run.stdout.toString(), calls: fs.readFileSync(log, "utf8").trim().split("\n") };
}

describe("setup.sh", () => {
	test("removes the old pied-pager-omp, then links for both agents", () => {
		const { code, out, calls } = setup({ LEGACY: "1" });
		expect(code).toBe(0);
		expect(calls.filter(call => call.startsWith("omp"))).toEqual(["omp plugin list --json", "omp plugin uninstall pied-pager-omp", `omp plugin link ${path.dirname(SCRIPT)}`]);
		expect(out).toContain("All set");
	});

	test("leaves a missing old plugin alone", () => {
		const { code, calls } = setup();
		expect(code).toBe(0);
		expect(calls).not.toContain("omp plugin uninstall pied-pager-omp");
	});

	test("won't link next to an old plugin it couldn't remove, and says so", () => {
		const { code, out, calls } = setup({ LEGACY: "1", UNINSTALL_FAIL: "1" });
		expect(code).toBe(1);
		expect(calls.some(call => call.startsWith("omp plugin link"))).toBe(false);
		expect(out).toContain("npm uninstall failed");
		expect(out).toContain("didn't finish for Oh My Pi");
		expect(out).not.toContain("All set");
		// Pi still gets set up.
		expect(calls.some(call => call.startsWith("pi install"))).toBe(true);
	});

	test("reports a failed registration instead of All set", () => {
		const { code, out } = setup({ PI_FAIL: "1", LINK_FAIL: "1" });
		expect(code).toBe(1);
		expect(out).toContain("pi broke");
		expect(out).toContain("link broke");
		expect(out).toContain("didn't finish for Oh My Pi and Pi.");
	});
});
