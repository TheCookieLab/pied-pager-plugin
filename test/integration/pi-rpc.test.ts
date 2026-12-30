/**
 * End to end against a real Pi: `pi --mode rpc` on Node.js, loading Pied Pager the way Pi loads any
 * extension, with a scripted model that calls `ask`. This test plays both the RPC client (the
 * terminal) and a paired iPhone.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type Subprocess, spawn } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HostEvent } from "../../core/protocol";
import { freePort, TestDevice, tempHome, waitFor } from "../helpers";

const ROOT = path.resolve(import.meta.dir, "../..");
const PI_CLI = path.join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

type Line = Record<string, any>;

class PiProcess {
	readonly lines: Line[] = [];
	private constructor(
		readonly child: Subprocess<"pipe", "pipe", "pipe">,
		readonly port: number,
		readonly home: string,
	) {}

	/**
	 * Start Pi; `shared` starts a second window of the same computer (same Pied Pager home).
	 * `extension` is the Pied Pager entry Pi loads: the checkout's by default.
	 */
	static start(shared?: PiProcess, extension = path.join(ROOT, "pi/index.ts")): PiProcess {
		const temp = tempHome();
		let home = shared?.home;
		let port = shared?.port;
		if (!home || !port) {
			home = path.join(temp, "pied-pager");
			fs.mkdirSync(home);
			port = freePort();
			fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hostName: "Pi Test Mac", port, listen: "loopback" }));
		}
		const child = spawn(
			[
				"node",
				PI_CLI,
				"--mode",
				"rpc",
				"--no-session",
				"-e",
				extension,
				"-e",
				path.join(ROOT, "test/integration/faux-model.ts"),
				"--provider",
				"faux",
				"--model",
				"faux-1",
			],
			{
				cwd: temp,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				env: { ...process.env, HOME: temp, PI_CODING_AGENT_DIR: path.join(temp, "agent"), PIED_PAGER_HOME: home, PI_OFFLINE: "1" },
			},
		);
		const pi = new PiProcess(child, port, home);
		void pi.read();
		return pi;
	}

	private async read(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of this.child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let index: number;
			while ((index = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line.startsWith("{")) this.lines.push(JSON.parse(line));
			}
		}
	}

	send(message: Line): void {
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
		this.child.stdin.flush();
	}

	find(match: (line: Line) => boolean, timeoutMs = 15_000): Promise<Line> {
		return waitFor(() => this.lines.find(match), timeoutMs);
	}

	stop(): void {
		this.child.kill();
	}
}

const running: PiProcess[] = [];
afterEach(() => {
	for (const pi of running.splice(0)) pi.stop();
});

async function pairedPi(extension?: string) {
	const pi = PiProcess.start(undefined, extension);
	running.push(pi);
	pi.send({ id: "pair", type: "prompt", message: "/pager pair" });
	const widget = await pi.find(line => line.method === "setWidget" && Array.isArray(line.widgetLines));
	const codeLine: string = widget.widgetLines.find((text: string) => text.startsWith("Or enter code"));
	const [, code, baseUrl] = /code (\S+) at (\S+)/.exec(codeLine)!;
	expect(baseUrl).toBe(`https://127.0.0.1:${pi.port}`);
	const host = (await (await fetch(`${baseUrl}/v1/host`, { tls: { rejectUnauthorized: false } } as RequestInit)).json()) as { hostId: string };
	const phone = await TestDevice.create("Test iPhone");
	expect((await phone.pair(baseUrl!, host.hostId, code!)).status).toBe(200);
	await pi.find(line => line.method === "notify" && String(line.message).includes("paired with Test iPhone"));
	return { pi, phone, baseUrl: baseUrl! };
}

/** Pair a phone, ask from the model, answer on the phone, and check the model sees the answer. */
async function answerOnPhone(extension?: string) {
	const { pi, phone, baseUrl } = await pairedPi(extension);
	const events = await phone.stream(baseUrl);
	pi.send({ id: "go", type: "prompt", message: "Set up storage" });

	const dialog = await pi.find(line => line.method === "select");
	expect(dialog.title).toBe("Which database?\n\n📟 Also on Test iPhone. Answer wherever's handy.");
	expect(dialog.options).toEqual(["Postgres (recommended)", "SQLite", "✎ Something else…"]);
	const opened = (await events.next("request")) as Extract<HostEvent, { type: "request" }>;
	expect(opened.request.origin).toMatchObject({ hostName: "Pi Test Mac", subagent: false });
	expect(opened.request.form.fields[0]).toMatchObject({ name: "db", question: "Which database?" });

	const receipt = await phone.answer(baseUrl, opened.request.requestId, opened.request.revision, { db: "sqlite" });
	expect(receipt.status).toBe("accepted");
	await pi.find(line => line.method === "notify" && line.message === "📟 Answered on Test iPhone. Carrying on!");
	const reply = await pi.find(line => line.type === "message_end" && JSON.stringify(line).includes("Model saw:"));
	expect(JSON.stringify(reply)).toContain(JSON.stringify(`Model saw: User answers:\n${JSON.stringify({ db: "sqlite" }, null, 2)}`).slice(1, -1));
	expect(events.badSignatures).toBe(0);
	events.close();
}

describe("Pied Pager in a real Pi (Node.js)", () => {
	test("a phone answers a question the model asks, and the terminal dialog closes", async () => {
		await answerOnPhone();
	}, 60_000);

	test("answering in the terminal closes the question on the phone", async () => {
		const { pi, phone, baseUrl } = await pairedPi();
		const events = await phone.stream(baseUrl);
		pi.send({ id: "go", type: "prompt", message: "Set up storage" });
		const dialog = await pi.find(line => line.method === "select");
		const opened = (await events.next("request")) as Extract<HostEvent, { type: "request" }>;

		pi.send({ type: "extension_ui_response", id: dialog.id, value: "Postgres (recommended)" });
		const closed = (await events.next("closed")) as Extract<HostEvent, { type: "closed" }>;
		expect(closed.request).toMatchObject({ requestId: opened.request.requestId, state: "accepted", acceptedBy: { kind: "local" } });
		await pi.find(line => line.type === "message_end" && JSON.stringify(line).includes("Model saw: User answers"));
		const late = await phone.answer(baseUrl, opened.request.requestId, opened.request.revision, { db: "sqlite" });
		expect(late).toMatchObject({ status: "rejected", reason: "already_answered" });
		events.close();
	}, 60_000);

	test("a second Pi window's questions reach the phone through the first", async () => {
		const { pi, phone, baseUrl } = await pairedPi();
		const events = await phone.stream(baseUrl);
		const second = PiProcess.start(pi);
		running.push(second);
		second.send({ id: "go", type: "prompt", message: "Set up storage" });
		await second.find(line => line.method === "select");
		const opened = (await events.next("request")) as Extract<HostEvent, { type: "request" }>;
		expect((await phone.answer(baseUrl, opened.request.requestId, opened.request.revision, { db: "Valkey" })).status).toBe("accepted");
		await second.find(line => line.type === "message_end" && JSON.stringify(line).includes('\\"db\\": \\"Valkey\\"'));
		events.close();
	}, 60_000);
});

/**
 * The npm package as users get it: packed with `npm pack`, installed with npm into an empty folder
 * (so only `dependencies` come along, no dev or optional peer packages), and loaded by Pi from there.
 * Catches a file left out of `files`, or an import that only resolves inside the checkout.
 */
describe("the published package in a real Pi", () => {
	const dir = tempHome();
	let packed: string[] = [];
	let extension = "";
	// Under `npm publish` (prepublishOnly runs this suite) npm passes its own settings down as
	// npm_config_* variables, `dry_run` among them, which would turn these npm calls into no-ops.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));
	beforeAll(() => {
		const pack = Bun.spawnSync(["npm", "pack", "--json", "--pack-destination", dir], { cwd: ROOT, env, stderr: "pipe" });
		expect(pack.exitCode).toBe(0);
		// npm 12 answers with an object keyed by package name; older versions with an array.
		const packs = JSON.parse(pack.stdout.toString()) as Record<string, { filename: string; files: { path: string }[] }>;
		const [info] = Object.values(packs);
		packed = info!.files.map(file => file.path);
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true }));
		const install = Bun.spawnSync(["npm", "install", "--no-audit", "--no-fund", "--loglevel=error", path.join(dir, info!.filename)], {
			cwd: dir,
			env,
			stderr: "pipe",
		});
		expect(install.stderr.toString()).toBe("");
		expect(install.exitCode).toBe(0);
		extension = path.join(dir, "node_modules/pied-pager/pi/index.ts");
	}, 120_000);
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

	test("ships the plugin, its licence and readme, and nothing from the checkout's dev side", () => {
		expect(packed).toContain("LICENSE");
		expect(packed).toContain("README.md");
		expect(packed).toContain("omp/index.ts");
		expect(packed).toContain("pi/index.ts");
		expect(packed).toContain("core/hub.ts");
		// `/pager push setup` points at this guide by its path in the installed package.
		expect(packed).toContain("docs/push-setup.md");
		expect(packed.filter(file => /^(test|node_modules|dev|scripts)\/|^(setup\.sh|bun\.lock|tsconfig\.json)$/.test(file))).toEqual([]);
		// Neither harness is installed alongside it: each host brings its own.
		expect(fs.existsSync(path.join(dir, "node_modules/@earendil-works"))).toBe(false);
		expect(fs.existsSync(path.join(dir, "node_modules/@oh-my-pi"))).toBe(false);
	});

	test("pairs and answers from the installed copy", async () => {
		await answerOnPhone(extension);
	}, 60_000);
});
