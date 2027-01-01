/**
 * Remote Sudo's module, compiled here with the address and undefined-behaviour sanitizers and run the way
 * sudo runs it (test/sudo/harness.c). This test plays the plugin and the iPhone. Nothing touches the real sudo.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { tempHome } from "../helpers";
import { decodeSudoMessage, encodeSudoMessage, type SudoMessage } from "../sudo/message";

const HERE = path.resolve(import.meta.dir, "../sudo");
const SOURCE = path.resolve(import.meta.dir, "../../sudo");
const MAC = process.platform === "darwin";
const FLAGS = ["-std=c11", "-Wall", "-Wextra", "-Wshadow", "-Werror", "-g", "-O1", "-fsanitize=address,undefined", "-fno-sanitize-recover=all", "-D_GNU_SOURCE"];
const REACH_MS = 500;
const ANSWER_MS = 1500;
const MAX = 16384;

const work = tempHome();
const settingsFile = path.join(work, "sudo.conf");
const messageTest = path.join(work, "message_test");
const sudo = path.join(work, "sudo");

function compile(out: string, args: string[]): void {
	const result = spawnSync("cc", [...FLAGS, ...args, "-o", out], { cwd: HERE, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`cc failed (Remote Sudo's tests need a C compiler${MAC ? "" : " and OpenSSL's headers, libssl-dev"}):\n${result.stderr || result.error}`);
}

function newKey(): { hex: string; privateKey: KeyObject } {
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const jwk = publicKey.export({ format: "jwk" });
	return { hex: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("hex"), privateKey };
}
const sign = (key: KeyObject, message: Buffer) => createSign("sha256").update(message).sign({ key, dsaEncoding: "ieee-p1363" });
const phone = newKey();
const uid = process.getuid!() || 501;

const reply = (status: number, signature: Buffer = Buffer.alloc(64)) => Buffer.concat([Buffer.from([status]), signature]);
const NO = reply(0);
const ASKING = reply(2);
const signed = (signature: Buffer) => reply(1, signature);

function settings(socket: string, keys = [phone.hex], user = uid): string {
	return `pied-pager-sudo 1\nuser ${user}\nhost host-1\nname David’s Mac\nsocket ${socket}\n${keys.map(key => `key ${key}\n`).join("")}`;
}

type Plugin = (socket: net.Socket, message: Buffer, pid: number) => void;
interface Run {
	result: string;
	/** Messages that reached the plugin. */
	seen: Buffer[];
	pid?: number;
	ms: number;
}

let count = 0;
async function run(plugin: Plugin | undefined, options: { args?: string[]; settings?: (socket: string) => string; mode?: number; env?: Record<string, string>; argv0?: string; stdin?: "pipe"; program?: string } = {}): Promise<Run> {
	const socketPath = path.join(work, `s${count++}`);
	const seen: Buffer[] = [];
	let pid: number | undefined;
	const server = net.createServer(socket => {
		let data = Buffer.alloc(0);
		let done = false;
		socket.on("error", () => {});
		socket.on("data", (chunk: Buffer) => {
			data = Buffer.concat([data, chunk]);
			if (done || data.length < 4 || data.length < 4 + data.readUInt32BE(0)) return;
			done = true;
			pid = data.readUInt32BE(4);
			const message = data.subarray(8);
			seen.push(message);
			plugin!(socket, message, pid);
		});
	});
	if (plugin) await new Promise<void>(resolve => server.listen(socketPath, resolve));
	fs.rmSync(settingsFile, { force: true });
	fs.writeFileSync(settingsFile, (options.settings ?? settings)(socketPath));
	fs.chmodSync(settingsFile, options.mode ?? 0o644);
	const started = Date.now();
	const args = options.args ?? ["id", "-u"];
	const command: [string, string[]] = options.argv0 === undefined ? [options.program ?? sudo, args] : ["/bin/bash", ["-c", 'exec -a "$0" "$@"', options.argv0, sudo, ...args]];
	const child = spawn(...command, { cwd: work, detached: true, stdio: [options.stdin ?? "ignore", "pipe", "pipe"], env: { ...process.env, ...options.env } });
	let out = "";
	let err = "";
	child.stdout!.on("data", data => (out += data));
	child.stderr!.on("data", data => (err += data));
	await new Promise(resolve => child.on("close", resolve));
	server.close();
	if (err) throw new Error(err);
	if (pid !== undefined) expect(pid).toBe(child.pid!);
	return { result: out.trim(), seen, pid, ms: Date.now() - started };
}

const approve: Plugin = (socket, message) => {
	socket.write(ASKING);
	setTimeout(() => socket.end(signed(sign(phone.privateKey, message))), 50);
};
const YES = "yes ignore ignore yes";
const IGNORED = "ignore ignore ignore ignore";

beforeAll(() => {
	compile(messageTest, ["message_test.c", "../../sudo/message.c"]);
	compile(sudo, [
		"-Ifake-pam",
		`-DPP_SETTINGS_FILE="${settingsFile}"`,
		`-DPP_SUDO="${sudo}"`,
		`-DPP_REACH_MS=${REACH_MS}`,
		`-DPP_ANSWER_MS=${ANSWER_MS}`,
		"harness.c",
		"../../sudo/message.c",
		...(MAC ? ["../../sudo/verify_apple.c", "-framework", "Security", "-framework", "CoreFoundation"] : ["-Wno-deprecated-declarations", "verify_openssl.c", "-lcrypto"]),
	]);
}, 60_000);

describe("the message", () => {
	const fixtures = JSON.parse(fs.readFileSync(path.join(HERE, "messages.json"), "utf8")) as { name: string; fields: Record<string, any>; message: string }[];
	const hex = (value: Buffer | string) => (typeof value === "string" ? Buffer.from(value) : value).toString("hex");
	const environment = (variables: Record<string, string>) => Object.entries(variables).map(([name, value]) => `${name}=${value}\0`).join("");
	const encodeInC = (message: SudoMessage) =>
		spawnSync(messageTest, ["encode", String(message.uid), String(message.issuedAt), String(message.expiresAt), ...[message.nonce, message.hostId, message.hostName, message.user, message.service, message.folder, message.input, environment(message.environment), ...message.args].map(hex)], {
			encoding: "utf8",
		}).stdout.trim() as string;

	for (const fixture of fixtures) {
		test(`module, plugin and app agree: ${fixture.name}`, () => {
			const { nonce, args, ...rest } = fixture.fields;
			const message = { ...rest, nonce: Buffer.from(nonce, "hex"), args: args.map((arg: string) => Buffer.from(arg, "hex")) } as SudoMessage;
			const expected = Buffer.from(fixture.message, "base64");
			expect(encodeSudoMessage(message).equals(expected)).toBe(true);
			expect(encodeInC(message)).toBe(expected.toString("hex"));
			expect(encodeSudoMessage(decodeSudoMessage(expected)).equals(expected)).toBe(true);
		});
	}

	test("a message over 16 KB, or not from sudo, is refused", () => {
		const base = { ...decodeSudoMessage(Buffer.from(fixtures[0]!.message, "base64")) };
		const room = MAX - encodeSudoMessage({ ...base, args: [Buffer.from("sudo"), Buffer.alloc(0)] }).length;
		expect(encodeInC({ ...base, args: [Buffer.from("sudo"), Buffer.alloc(room, "a")] })).toHaveLength(MAX * 2);
		expect(encodeInC({ ...base, args: [Buffer.from("sudo"), Buffer.alloc(room + 1, "a")] })).toBe("refused");
		for (const name of ["", "notsudo", "sudoedit", "/tmp/xsudo"]) expect(encodeInC({ ...base, args: [Buffer.from(name), Buffer.from("id")] })).toBe("refused");
	});

	test("broken input never reads or writes out of bounds", () => {
		const result = spawnSync(messageTest, ["fuzz", "300000"], { encoding: "utf8" });
		expect(result.stderr).toBe("");
		expect(result.stdout.trim()).toBe("survived 300000 rounds, some accepted");
	}, 30_000);
});

describe("the settings file", () => {
	const read = (text: string, user = 501) => spawnSync(messageTest, ["settings", String(user)], { input: text, encoding: "utf8" }).stdout.trim();
	const good = settings("/s", [phone.hex], 501);
	const other = settings("/t", [phone.hex, phone.hex], 502).split("\n").slice(1).join("\n");

	test("gives each user their own block", () => {
		expect(read(good)).toBe("host-1|David’s Mac|/s|1");
		expect(read(good + other, 502)).toBe("host-1|David’s Mac|/t|2");
		expect(read(good + other, 503)).toBe("refused");
		expect(read(good, 0)).toBe("refused");
	});

	test("anything off refuses the whole file", () => {
		for (const bad of [
			"",
			good.replace("sudo 1", "sudo 2"),
			good.slice(0, -1),
			`${good}extra line\n`,
			`${good}nospace\n`,
			good + good.split("\n").slice(1).join("\n"),
			good.replace("host host-1\n", ""),
			good.replace("host host-1\n", "host host-1\nhost host-2\n"),
			good.replace("name David", "name \x07David"),
			good.replace("socket /s", "socket s"),
			good.replace("socket /s", `socket /${"s".repeat(103)}`),
			good.replace("user 501", "user 0501"),
			good.replace("user 501", "user 4294967797"),
			good.replace("user 501", "user 501x"),
			good.replace(phone.hex, phone.hex.slice(2)),
			good.replace(phone.hex, phone.hex.toUpperCase().replace(/^04/, "0G")),
			good.replace(phone.hex, `02${phone.hex.slice(2)}`),
			good.replace(/key .*\n/, ""),
			good + `key ${phone.hex}\n`.repeat(4),
			`${good}user 502\n`,
		])
			expect(read(bad)).toBe("refused");
	});
});

describe("the module", () => {
	test("accepts a signature over exactly what sudo was asked to run, and asks once", async () => {
		const args = ["-u", "root", "/usr/bin/printf", "%s|", "a b", "", "x\ny", `'"`, "🙂", "\u202egnp.sh", "--"];
		const before = Date.now();
		const { result, seen } = await run(approve, { args });
		expect(result).toBe(YES);
		expect(seen).toHaveLength(1);
		const message = decodeSudoMessage(seen[0]!);
		expect(message.args.map(String)).toEqual([sudo, ...args]);
		expect(message).toMatchObject({ hostId: "host-1", hostName: "David’s Mac", uid, user: "tester", service: "sudo", folder: fs.realpathSync(work), input: "null" });
		expect(message.environment.PATH).toBe(process.env.PATH!);
		expect(message.nonce).toHaveLength(32);
		expect(message.issuedAt).toBeGreaterThanOrEqual(before);
		expect(message.expiresAt - message.issuedAt).toBe(ANSWER_MS);
	});

	test("every request has a new nonce, and any of the user's keys works", async () => {
		const both = (socket: string) => settings(socket, [newKey().hex, phone.hex]);
		const [one, two] = [await run(approve, { settings: both }), await run(approve, { settings: both })];
		expect([one.result, two.result]).toEqual([YES, YES]);
		expect(decodeSudoMessage(one.seen[0]!).nonce.equals(decodeSudoMessage(two.seen[0]!).nonce)).toBe(false);
	});

	test("an empty name in front can't shift the command the phone sees", async () => {
		const { result, seen } = await run(approve, { argv0: "", args: ["/tmp/sudo", "id"] });
		expect(result).toBe(IGNORED);
		expect(seen).toHaveLength(0);
	});

	test("the phone is told about everything else that can change what runs", async () => {
		const env = { PATH: `/tmp/evil:${process.env.PATH}`, SHELL: "/tmp/evil/sh", HOME: "/tmp/evil", EDITOR: "/tmp/evil/ed", VISUAL: "", SUDO_EDITOR: "x y" };
		const { result, seen } = await run(approve, { args: ["ls"], env, stdin: "pipe" });
		expect(result).toBe(YES);
		const message = decodeSudoMessage(seen[0]!);
		expect(message.environment).toEqual(env);
		expect(["pipe", "socket"]).toContain(message.input);
	});

	test("sudo under another name, or with a variable given twice, isn't for the phone", async () => {
		const link = path.join(work, "sudoedit");
		fs.symlinkSync(sudo, link);
		const program = path.join(work, "start");
		fs.writeFileSync(`${program}.c`, `#include <unistd.h>\nint main(int c, char **v) { (void)c; char *twice[] = {"PATH=/usr/bin", "PATH=/tmp/evil", 0}, *none[] = {"HOME=/", 0}, *once[] = {"PATH=/usr/bin", 0}; char *a[] = {"sudo", "id", 0}; return execve(v[2], a, *v[1] == 't' ? twice : *v[1] == 'n' ? none : once); }\n`);
		expect(spawnSync("cc", ["-o", program, `${program}.c`]).status).toBe(0);
		for (const [kind, file, expected] of [["once", sudo, YES], ["once", link, IGNORED], ["twice", sudo, IGNORED], ["none", sudo, IGNORED]] as const) {
			const { result, seen } = await run(approve, { program, args: [kind, file] });
			expect(result).toBe(expected);
			expect(seen).toHaveLength(expected === YES ? 1 : 0);
		}
	});

	test("refuses a signature for anything but this request", async () => {
		const stranger = newKey();
		const earlier = (await run(approve)).seen[0]!;
		const changed = (message: Buffer, change: Partial<SudoMessage>) => encodeSudoMessage({ ...decodeSudoMessage(message), ...change });
		const wrong: ((message: Buffer) => Buffer)[] = [
			message => sign(stranger.privateKey, message),
			() => sign(phone.privateKey, earlier),
			() => randomBytes(64),
			() => Buffer.alloc(64),
			() => Buffer.alloc(64, 0xff),
			message => sign(phone.privateKey, message.subarray(0, -1)),
			message => sign(phone.privateKey, changed(message, { nonce: randomBytes(32) })),
			message => sign(phone.privateKey, changed(message, { hostId: "host-2" })),
			message => sign(phone.privateKey, changed(message, { hostName: "Mac" })),
			message => sign(phone.privateKey, changed(message, { uid: 7 })),
			message => sign(phone.privateKey, changed(message, { user: "root" })),
			message => sign(phone.privateKey, changed(message, { service: "su" })),
			message => sign(phone.privateKey, changed(message, { folder: "/" })),
			message => sign(phone.privateKey, changed(message, { issuedAt: 1 })),
			message => sign(phone.privateKey, changed(message, { expiresAt: 9e12 })),
			message => sign(phone.privateKey, changed(message, { input: "pipe" })),
			message => sign(phone.privateKey, changed(message, { environment: { PATH: "/usr/bin" } })),
			message => sign(phone.privateKey, changed(message, { args: [Buffer.from("sudo"), Buffer.from("true")] })),
		];
		for (const make of wrong) {
			const { result, seen } = await run((socket, message) => {
				socket.write(ASKING);
				socket.end(signed(make(message)));
			});
			expect(result).toBe(IGNORED);
			expect(seen).toHaveLength(1);
		}
	}, 30_000);

	test("a plugin that misbehaves changes nothing, and never holds sudo past its limits", async () => {
		const plugins: [Plugin, number][] = [
			[socket => socket.end(NO), REACH_MS],
			[socket => socket.end(), REACH_MS],
			[socket => socket.destroy(), REACH_MS],
			[() => {}, REACH_MS],
			[socket => socket.write(ASKING.subarray(0, 30)), REACH_MS],
			[socket => socket.end(randomBytes(4000)), REACH_MS],
			// A right signature without "asking" first isn't the protocol.
			[(socket, message) => socket.end(signed(sign(phone.privateKey, message))), REACH_MS],
			[socket => socket.write(ASKING), ANSWER_MS],
			[socket => socket.end(Buffer.concat([ASKING, NO])), ANSWER_MS],
			[socket => socket.end(Buffer.concat([ASKING, ASKING])), ANSWER_MS],
			[(socket, message) => socket.end(Buffer.concat([ASKING, signed(sign(phone.privateKey, message)).subarray(0, 64)])), ANSWER_MS],
			// Right, but too late.
			[(socket, message) => { socket.write(ASKING); setTimeout(() => socket.end(signed(sign(phone.privateKey, message))), ANSWER_MS + 100); }, ANSWER_MS],
		];
		for (const [plugin, limit] of plugins) {
			const { result, ms } = await run(plugin);
			expect(result).toBe(IGNORED);
			expect(ms).toBeLessThan(limit + 600);
		}
	}, 30_000);

	test("with no plugin listening, sudo goes straight on", async () => {
		const { result, ms } = await run(undefined);
		expect(result).toBe(IGNORED);
		expect(ms).toBeLessThan(REACH_MS);
	});

	test("asks nobody unless it's set up, for sudo, for the person who ran it", async () => {
		const cases: Parameters<typeof run>[1][] = [
			{ settings: socket => settings(socket, [phone.hex], uid + 1) },
			{ settings: socket => `${settings(socket)}junk\n` },
			{ mode: 0o666 },
			{ mode: 0o664 },
			{ env: { FAKE_SERVICE: "login" } },
			{ env: { FAKE_USER: String(uid + 1) } },
			{ args: ["x".repeat(MAX)] },
			{ env: { PATH: "x".repeat(MAX) } },
		];
		for (const options of cases) {
			const { result, seen } = await run(approve, options);
			expect(result).toBe(IGNORED);
			expect(seen).toHaveLength(0);
		}
	});

	test("stops waiting when whatever started sudo is gone", async () => {
		const socketPath = path.join(work, "orphan");
		let closed: (() => void) | undefined;
		const gone = new Promise<void>(resolve => (closed = resolve));
		let reached: (() => void) | undefined;
		const asking = new Promise<void>(resolve => (reached = resolve));
		const server = net.createServer(socket => {
			socket.on("error", () => {});
			socket.once("data", () => {
				socket.write(ASKING);
				reached!();
			});
			socket.on("close", () => closed!());
		});
		await new Promise<void>(resolve => server.listen(socketPath, resolve));
		fs.writeFileSync(settingsFile, settings(socketPath));
		fs.chmodSync(settingsFile, 0o644);
		const shell = spawn("/bin/sh", ["-c", `"${sudo}" id; true`], { detached: true, stdio: "ignore" });
		await asking;
		const started = Date.now();
		shell.kill("SIGKILL");
		await gone;
		expect(Date.now() - started).toBeLessThan(900);
		server.close();
	});
});
