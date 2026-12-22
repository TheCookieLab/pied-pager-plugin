/**
 * Follow through on a real model, by hand: small coding tasks in throwaway Git projects, each followed with
 * `/pager follow`, and one JSON line per task on how it went. It costs real model calls.
 *
 *     bun dev/follow-trial.ts <omp|pi> <tasks> <agent command…>
 *
 * The agent keeps its own settings and sign-in; Pied Pager gets a home of its own, with a pretend iPhone on Plus.
 */
import { spawn } from "bun";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isCheck } from "../core/follow";
import type { StoredSession } from "../core/sessions";

const [agent, count, ...cli] = process.argv.slice(2);
if ((agent !== "omp" && agent !== "pi") || !Number(count) || cli.length === 0) {
	console.error("Usage: bun dev/follow-trial.ts <omp|pi> <tasks> <agent command…>");
	process.exit(2);
}

const TASKS = [
	"Quoted commas break parseLine in csv.js. Fix it, run npm test and stop before committing.",
	"Quoted commas break parseLine in csv.js. Fix it and run npm test. Once the tests pass, add a short doc comment above parseLine that says what it handles. Don't commit.",
	"parseLine in csv.js should handle commas inside quotes. Get the tests green, then rename its parameter to `row`.",
	"Make the failing test in csv.test.js pass, then write a short README.md that shows how to use parseLine.",
	"Fix parseLine so that npm test passes. Afterwards add one more test, for an empty field.",
];
const TASK_LIMIT_MS = 5 * 60_000;

function project(dir: string): string {
	const work = path.join(dir, "csv-import");
	fs.mkdirSync(work);
	const files = {
		"package.json": JSON.stringify({ name: "csv-import", type: "module", scripts: { test: "node --test" } }, null, 2),
		"csv.js": 'export function parseLine(line) {\n\treturn line.split(",");\n}\n',
		"csv.test.js":
			'import assert from "node:assert";\nimport test from "node:test";\nimport { parseLine } from "./csv.js";\n\ntest("plain", () => assert.deepEqual(parseLine("a,b"), ["a", "b"]));\ntest("quoted comma", () => assert.deepEqual(parseLine(\'a,"b,c"\'), ["a", "b,c"]));\n',
	};
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(work, name), text);
	for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=trial", "-c", "user.email=trial@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "start"]]) execFileSync("git", args, { cwd: work });
	return work;
}

async function run(task: number): Promise<object> {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "follow-trial-")));
	const work = project(dir);
	const home = path.join(dir, "pied-pager");
	fs.mkdirSync(home);
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hostName: "Trial", port: 20_000 + 2 * Math.floor(Math.random() * 20_000), listen: "loopback", summaries: false, updates: "off" }));
	const now = Date.now();
	fs.writeFileSync(path.join(home, "devices.json"), JSON.stringify({ devices: [{ deviceId: "trial", name: "Trial iPhone", publicKey: "", pairedAt: new Date(now).toISOString(), plusUntil: new Date(now + 86_400_000).toISOString() }] }));

	const child = spawn([...cli, "--mode", "rpc", "--no-session", "--no-extensions", "-e", path.join(import.meta.dir, "..", agent!, "index.ts")], {
		cwd: work,
		stdin: "pipe",
		stdout: "pipe",
		stderr: Bun.file(path.join(dir, "stderr.txt")),
		env: { ...process.env, PIED_PAGER_HOME: home, PIED_PAGER_RPC_SESSIONS: "1" },
	});
	const send = (message: object) => {
		child.stdin.write(`${JSON.stringify(message)}\n`);
		child.stdin.flush();
	};
	const commands: string[] = [];
	let model: string | undefined;
	let reply = "";
	let error: string | undefined;
	const until = now + TASK_LIMIT_MS;
	const log = fs.createWriteStream(path.join(dir, "out.jsonl"));
	void (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines.filter(text => text.startsWith("{"))) {
				log.write(`${line}\n`);
				const event = JSON.parse(line);
				if (event.method === "confirm") send({ type: "extension_ui_response", id: event.id, confirmed: true });
				if (event.method === "notify" && String(event.message).startsWith("🧭 Ready")) send({ id: "task", type: "prompt", message: TASKS[task % TASKS.length] });
				else if (event.method === "notify" && String(event.message).startsWith("🧭")) error = event.message;
				if (event.type === "tool_execution_start" && event.toolName === "bash") commands.push(String(event.args?.command));
				if (event.type === "message_end" && event.message?.role === "assistant") {
					model = event.message.model ?? model;
					if (event.message.stopReason === "error") error = event.message.errorMessage ?? "the model failed";
					reply = (event.message.content ?? []).map((part: { text?: string }) => part.text ?? "").join("") || reply;
				}
			}
		}
	})();
	// The extension needs a moment to load before it knows the command.
	await Bun.sleep(4000);
	send({ id: "follow", type: "prompt", message: "/pager follow" });

	const stored = (): StoredSession["session"] | undefined => {
		try {
			const file = fs.readdirSync(path.join(home, "sessions")).find(name => name.endsWith(".json") && name !== "budget.json");
			return file ? (JSON.parse(fs.readFileSync(path.join(home, "sessions", file), "utf8")) as StoredSession).session : undefined;
		} catch {
			return undefined;
		}
	};
	while (Date.now() < until && !error) {
		await Bun.sleep(300);
		const session = stored();
		if (session?.state === "resting" && session.follow && session.follow.state !== "following") break;
	}
	const follow = stored()?.follow;
	child.kill();
	const tests = commands.filter(command => /\bnpm\b.*\btest\b|node --test/.test(command));
	return {
		agent,
		task: (task % TASKS.length) + 1,
		model,
		state: follow?.state,
		reason: follow?.reason,
		steps: follow?.steps,
		counted: `${tests.filter(command => isCheck(command, work, work)).length}/${tests.length}`,
		others: tests.filter(command => !isCheck(command, work, work)),
		seconds: Math.round((Date.now() - now) / 1000),
		reply: reply.slice(-240),
		...(error ? { error } : {}),
		dir,
	};
}

for (let task = 0; task < Number(count); task++) console.log(JSON.stringify(await run(task)));
process.exit(0);
