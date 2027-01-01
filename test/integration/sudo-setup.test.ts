/**
 * Remote Sudo's setup and removal (sudo/setup.sh), run against a folder that stands in for the Mac's disk.
 * `su` and `codesign` are stand-ins there; the stand-in sudo breaks when a line names a missing module, as
 * the real one does.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SOURCE = path.resolve(import.meta.dir, "../../sudo/setup.sh");
const KEY = `04${"ab".repeat(64)}`;
const OTHER_KEY = `04${"cd".repeat(64)}`;
const print = (key: string) => createHash("sha256").update(Buffer.from(key, "hex")).digest("hex").slice(0, 32).replace(/(.{4})(?=.)/g, "$1 ");
// From `id`, as setup.sh has it: Bun calls the account "unknown" where USER isn't set, as on the release runner.
const user = process.getuid!() ? spawnSync("id", ["-un"], { encoding: "utf8" }).stdout.trim() : "nobody";
const uid = spawnSync("id", ["-u", user], { encoding: "utf8" }).stdout.trim();

let disk: string;
let plugin: string;
const disks: string[] = [];
afterAll(() => disks.forEach(folder => fs.rmSync(folder, { recursive: true, force: true })));

const at = (file: string) => path.join(disk, file);
const PAM = "etc/pam.d/sudo_local";
const MODULE = "Library/PiedPager/pam_piedpager.so";
const write = (file: string, text: string, mode = 0o644) => {
	fs.mkdirSync(path.dirname(at(file)), { recursive: true, mode: 0o755 });
	fs.rmSync(at(file), { force: true });
	fs.writeFileSync(at(file), text, { mode });
	fs.chmodSync(at(file), mode);
};
const read = (file: string) => fs.readFileSync(at(file), "utf8");
const exists = (file: string) => fs.existsSync(at(file));

beforeEach(() => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pp-sudo-"));
	disks.push(base);
	disk = path.join(base, "disk");
	plugin = path.join(base, "plugin");
	fs.mkdirSync(plugin);
	fs.copyFileSync(SOURCE, path.join(plugin, "setup.sh"));
	fs.writeFileSync(path.join(plugin, "pam_piedpager.so"), "SIGNED module 1");
	for (const folder of ["", "Library", "private/var/tmp", "etc/pam.d", "etc/sudoers.d", "usr/bin"]) fs.mkdirSync(at(folder), { recursive: true, mode: 0o755 });
	write("etc/pam.d/sudo", "# sudo: auth account password session\nauth       include        sudo_local\nauth       required       pam_opendirectory.so\n", 0o444);
	write("etc/sudoers", "root ALL=(ALL) ALL\n", 0o440);
	write("usr/bin/codesign", `#!/bin/sh\nfor file; do :; done\nhead -c 6 "$file" | grep -q SIGNED\n`, 0o755);
	write(
		"usr/bin/su",
		`#!/bin/sh
[ ! -e "${disk}/say" ] || { cat "${disk}/say"; exit 1; }
modules="$(cat "${disk}/${PAM}" 2>/dev/null | awk '$1 == "auth" && $3 ~ /^\\// { print $3 }')"
for module in $modules; do
	[ -e "$module" ] || { echo "sudo: unable to initialize PAM: No such file or directory"; exit 1; }
	grep -q broken "$module" && { echo "sudo: unable to initialize PAM: Exec format error"; exit 1; }
done
echo "sudo: a password is required"
exit 1
`,
		0o755,
	);
});

function setup(mode: string, options: { args?: Record<string, string>; answer?: string; user?: string; uid?: string } = {}) {
	const args: Record<string, string> = mode === "install" ? { "--host-id": "host-1", "--host-name": "David’s \"Mac\" $(x)", "--socket": "/Users/me/.omp/pied-pager/sudo.sock", "--key": KEY, ...options.args } : {};
	const run = spawnSync("/bin/bash", [path.join(plugin, "setup.sh"), mode, "--test-root", disk, ...Object.entries(args).flat()], {
		encoding: "utf8",
		input: `${options.answer ?? "yes"}\n`,
		env: { ...process.env, BASH_ENV: "", SUDO_USER: options.user ?? user, SUDO_UID: options.uid ?? uid },
	});
	return { code: run.status, out: run.stdout, err: run.stderr };
}
const check = (as = uid) => setup("check", { uid: as }).out.trim();

/** Every file on the disk with its mode and content. */
function snapshot(): Record<string, string> {
	const files: Record<string, string> = {};
	for (const name of fs.readdirSync(disk, { recursive: true }) as string[]) {
		const info = fs.lstatSync(at(name));
		files[name] = `${info.mode.toString(8)} ${info.isFile() ? read(name) : ""}`;
	}
	return files;
}
const touchID = "# sudo_local: local config file\nauth       sufficient     pam_tid.so\n";
const line = () => `auth       sufficient     ${at(MODULE)} # pied-pager\n`;

describe("Remote Sudo setup", () => {
	test("adds one line and its own folder, nothing else", () => {
		const before = snapshot();
		expect(check()).toBe("off");
		const { code, out } = setup("install");
		expect(code).toBe(0);
		expect(out).toContain(print(KEY));
		expect(out).toContain("Remote Sudo is on");
		const after = snapshot();
		const added = Object.keys(after).filter(name => !(name in before));
		expect(added.sort()).toEqual(["Library/PiedPager", "Library/PiedPager/created-sudo_local", MODULE, "Library/PiedPager/sudo.conf", PAM].sort());
		for (const name of Object.keys(before)) expect(after[name]).toBe(before[name]!);
		expect(read(PAM)).toBe(line());
		expect(fs.statSync(at(PAM)).mode & 0o777).toBe(0o444);
		expect(read("Library/PiedPager/sudo.conf")).toBe(`pied-pager-sudo 1\nuser ${uid}\nhost host-1\nname David’s "Mac" $(x)\nsocket /Users/me/.omp/pied-pager/sudo.sock\nkey ${KEY}\n`);
		expect(check()).toBe(`on ${print(KEY)}`);
	});

	test("its line goes before Touch ID, and running it again changes only what's new", () => {
		write(PAM, touchID, 0o444);
		setup("install");
		expect(read(PAM)).toBe(line() + touchID);
		fs.writeFileSync(path.join(plugin, "pam_piedpager.so"), "SIGNED module 2");
		expect(setup("install", { args: { "--key": OTHER_KEY } }).code).toBe(0);
		expect(read(PAM)).toBe(line() + touchID);
		expect(read(MODULE)).toBe("SIGNED module 2");
		expect(read("Library/PiedPager/sudo.conf")).not.toContain(KEY);
		expect(check()).toBe(`on ${print(OTHER_KEY)}`);
	});

	for (const [name, original, mode] of [["no sudo_local", undefined, 0], ["Touch ID", touchID, 0o444], ["another mode", touchID, 0o644], ["no last newline", touchID.trimEnd(), 0o444], ["an empty file", "", 0o444]] as const)
		test(`off puts back what was there: ${name}`, () => {
			if (original !== undefined) write(PAM, original, mode);
			const before = snapshot();
			setup("install");
			const { code, out } = setup("remove");
			expect(code).toBe(0);
			expect(out).toContain("Remote Sudo is off");
			expect(snapshot()).toEqual(before);
			expect(check()).toBe("off");
			expect(setup("remove").out).toContain("isn't set up");
		});

	test("off keeps lines others added since", () => {
		setup("install");
		write(PAM, touchID + read(PAM) + "# mine\n", 0o444);
		expect(check()).toStartWith("repair Another line");
		expect(setup("remove").code).toBe(0);
		expect(read(PAM)).toBe(`${touchID}# mine\n`);
		expect(exists("Library/PiedPager")).toBe(false);
	});

	test("two accounts on one Mac each keep their own key", () => {
		setup("install");
		const settings = "Library/PiedPager/sudo.conf";
		write(settings, `${read(settings)}user 777\nhost host-2\nname Other\nsocket /o\nkey ${OTHER_KEY}\n`);
		expect(check("777")).toBe(`on ${print(OTHER_KEY)}`);
		expect(setup("install").code).toBe(0);
		expect(read(settings).match(/^user /gm)).toHaveLength(2);
		expect(setup("remove").out).toContain("stays on for the other accounts");
		expect(check()).toBe("off");
		expect(check("777")).toBe(`on ${print(OTHER_KEY)}`);
		expect(read(PAM)).toBe(line());
	});
});

describe("Remote Sudo setup that can't finish", () => {
	const refused = (expected: string, options?: Parameters<typeof setup>[1], mode = "install") => {
		const before = snapshot();
		const { code, out, err } = setup(mode, options);
		expect(err).toContain(expected);
		expect(code).toBe(1);
		expect(out).not.toContain("Remote Sudo is on");
		expect(snapshot()).toEqual(before);
	};

	test("the codes don't match", () => {
		refused("Stopped.", { answer: "no" });
		refused("Stopped.", { answer: "" });
	});

	test("the module isn't ours, is missing, or doesn't load", () => {
		fs.writeFileSync(path.join(plugin, "pam_piedpager.so"), "something else");
		refused("isn't signed by Pied Pager");
		fs.writeFileSync(path.join(plugin, "pam_piedpager.so"), "SIGNED but broken");
		refused("Sudo didn't accept the module");
		fs.rmSync(path.join(plugin, "pam_piedpager.so"));
		refused("has no sudo module");
	});

	test("a failed update goes back to the version that worked", () => {
		write(PAM, touchID, 0o444);
		setup("install");
		fs.writeFileSync(path.join(plugin, "pam_piedpager.so"), "SIGNED but broken");
		refused("Sudo didn't accept the module", { args: { "--key": OTHER_KEY } });
		expect(check()).toBe(`on ${print(KEY)}`);
	});

	test("the details are damaged", () => {
		const bad: Record<string, string>[] = [
			{ "--key": "" },
			{ "--key": KEY.slice(2) },
			{ "--key": `${KEY}00` },
			{ "--key": `02${KEY.slice(2)}` },
			{ "--key": `${KEY.slice(0, -1)}g` },
			{ "--key": `${KEY.slice(0, -1)}\n` },
			{ "--host-id": "" },
			{ "--host-id": "a b" },
			{ "--host-id": "a\nuser 0" },
			{ "--host-name": "" },
			{ "--host-name": "a\nkey b" },
			{ "--host-name": "a".repeat(256) },
			{ "--socket": "relative" },
			{ "--socket": "/a\nkey b" },
			{ "--socket": `/${"a".repeat(103)}` },
			{ "--surprise": "x" },
		];
		for (const args of bad) refused("🚧", { args });
	});

	test("folders someone else can change, links, and Macs that don't fit", () => {
		fs.chmodSync(at("Library"), 0o775);
		refused("can be changed by someone other than root");
		fs.chmodSync(at("Library"), 0o755);
		fs.mkdirSync(at("Library/PiedPager"));
		fs.chmodSync(at("Library/PiedPager"), 0o777);
		refused("can be changed by someone other than root");
		fs.rmdirSync(at("Library/PiedPager"));
		write(PAM, touchID, 0o666);
		refused("can be changed by someone other than root");
		fs.rmSync(at(PAM));
		fs.symlinkSync("/dev/null", at(PAM));
		refused("is a link");
		refused("is a link", {}, "remove");
		fs.rmSync(at(PAM));
		write("etc/pam.d/sudo", "auth required pam_opendirectory.so\n", 0o444);
		refused("needs macOS 14");
	});

	test("root, or a sudo that asks for nothing", () => {
		refused("from your own account", { user: "root" });
		refused("from your own account", { user: "" });
		write("say", "");
		refused("doesn't ask for a password");
	});

	test("status names what's wrong", () => {
		setup("install");
		const good = read(MODULE);
		fs.rmSync(at(MODULE));
		expect(check()).toContain("sudo can't start");
		write(MODULE, "something else");
		expect(check()).toBe("repair The module isn't signed by Pied Pager.");
		write(MODULE, good, 0o666);
		expect(check()).toContain("Someone other than root");
		write(MODULE, good);
		fs.rmSync(at(PAM));
		expect(check()).toStartWith("repair The Pied Pager line is missing");
		expect(setup("install").code).toBe(0);
		expect(check()).toBe(`on ${print(KEY)}`);
	});
});

describe("a release", () => {
	const build = () => {
		const { status, stdout, stderr } = spawnSync("/bin/bash", [path.join(plugin, "build.sh"), "--check"], { encoding: "utf8" });
		return { code: status, said: stdout + stderr };
	};
	const hash = (...files: string[]) => createHash("sha256").update(Buffer.concat(files.map(file => fs.readFileSync(path.join(plugin, file))))).digest("hex");
	const SOURCES = ["message.h", "message.c", "verify.h", "verify_apple.c", "pam_piedpager.c", "build.sh"];

	test("carries only a module built from the source beside it", () => {
		for (const file of SOURCES) fs.copyFileSync(path.join(path.dirname(SOURCE), file), path.join(plugin, file));
		expect(build()).toMatchObject({ code: 1, said: expect.stringContaining("No signed sudo module") });
		fs.writeFileSync(path.join(plugin, "pam_piedpager.so.record"), `source ${hash(...SOURCES)}\nmodule ${hash("pam_piedpager.so")}\n`);
		// A Mac goes on to check the signature, which this stand-in doesn't have.
		if (process.platform === "darwin") expect(build().said).toContain("isn't signed with our Developer ID");
		else expect(build().code).toBe(0);

		fs.appendFileSync(path.join(plugin, "pam_piedpager.so"), "x");
		expect(build()).toMatchObject({ code: 1, said: expect.stringContaining("doesn't match its source") });
		fs.writeFileSync(path.join(plugin, "pam_piedpager.so.record"), `source ${hash(...SOURCES)}\nmodule ${hash("pam_piedpager.so")}\n`);
		fs.appendFileSync(path.join(plugin, "message.c"), "\n");
		expect(build()).toMatchObject({ code: 1, said: expect.stringContaining("doesn't match its source") });
	});
});
