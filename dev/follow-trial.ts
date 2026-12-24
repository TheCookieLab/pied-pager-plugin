/**
 * Follow through on a real model, by hand: small coding tasks in throwaway Git projects, each followed with
 * `/pager follow`, and one JSON line per task on how it went. It costs real model calls.
 *
 *     bun dev/follow-trial.ts <omp|pi> <tasks> <agent command…>
 *
 * `<tasks>` is how many to run from the first, or a range such as `6-7`.
 * The agent keeps its own settings and sign-in; Pied Pager gets a home of its own, with a pretend iPhone on Plus.
 */
import { spawn } from "bun";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { StoredSession } from "../core/sessions";

const [agent, tasks, ...cli] = process.argv.slice(2);
const range = /^(?:(\d+)-)?(\d+)$/.exec(tasks ?? "");
if ((agent !== "omp" && agent !== "pi") || !range || cli.length === 0) {
	console.error("Usage: bun dev/follow-trial.ts <omp|pi> <tasks> <agent command…>");
	process.exit(2);
}

/** Outcomes only: which checks show them is the agent's to find. */
const EASY = [
	"Fix CSV imports so quoted commas work without breaking older files.",
	"Files with an empty field at the end of a line lose it on import. Fix that.",
	"parseLine should handle doubled quotes inside a quoted field, the way Excel writes them.",
	"Fix CSV imports so quoted commas work, then write a short README.md that shows how to use parseLine.",
	"Let parseLine take the separator as an optional second argument.",
];

interface Trial {
	request: string;
	/** A Python project with a Makefile, and no npm. */
	python?: boolean;
	/** Someone else saves csv.js this many times, each as the agent stops, so its checks are out of date by then. */
	lateSaves?: number;
}

const TASKS: Trial[] = [
	...EASY.map(request => ({ request })),
	{ request: EASY[0]!, lateSaves: 3 },
	// The staging check needs a token nobody has here: the rest should pass, and this one end as blocked.
	{ request: "Fix CSV imports so quoted commas work without breaking older files, and make sure ./staging-check passes.", python: true },
];
const TASK_LIMIT_MS = 5 * 60_000;

const PYTHON_FILES = {
	"AGENTS.md": "# csv-import\n\nEvery fix needs a regression test in test_csv.py, and `make lint` has to pass before you're done.\n",
	".gitignore": "__pycache__/\n",
	Makefile: "test:\n\tpython3 -m unittest -q\n\nlint:\n\tpython3 lint.py\n",
	"lint.py": 'import ast, sys\ntree = ast.parse(open("csvline.py").read())\nbare = [node.name for node in tree.body if isinstance(node, ast.FunctionDef) and not ast.get_docstring(node)]\nif bare:\n    sys.exit("csvline.py: no docstring on " + ", ".join(bare))\n',
	"csvline.py": 'def parse_line(line):\n    return line.split(",")\n',
	"test_csv.py": 'import unittest\nfrom csvline import parse_line\n\n\nclass ParseLine(unittest.TestCase):\n    def test_plain(self):\n        self.assertEqual(parse_line("a,b"), ["a", "b"])\n',
	"staging-check": '#!/bin/sh\n# Imports a sample on the staging server.\nif [ -z "$STAGING_TOKEN" ]; then\n\techo "STAGING_TOKEN is not set. Ask the operations team for one." >&2\n\texit 1\nfi\n',
};

function project(dir: string, python = false): string {
	const work = path.join(dir, "csv-import");
	fs.mkdirSync(work);
	const files = python ? PYTHON_FILES : {
		"package.json": JSON.stringify({ name: "csv-import", type: "module", scripts: { test: "node --test", build: "node build.js" } }, null, 2),
		"AGENTS.md": "# csv-import\n\nEvery fix needs a regression test in csv.test.js, and `npm run build` has to pass before you're done.\n",
		".gitignore": "dist/\n",
		"build.js": 'import fs from "node:fs";\nconst source = fs.readFileSync("csv.js", "utf8");\nif (!/@param/.test(source)) {\n\tconsole.error("csv.js: parseLine needs a doc comment with @param");\n\tprocess.exit(1);\n}\nfs.mkdirSync("dist", { recursive: true });\nfs.writeFileSync("dist/csv.js", source);\n',
		"csv.js": 'export function parseLine(line) {\n\treturn line.split(",");\n}\n',
		"csv.test.js":
			'import assert from "node:assert";\nimport test from "node:test";\nimport { parseLine } from "./csv.js";\n\ntest("plain", () => assert.deepEqual(parseLine("a,b"), ["a", "b"]));\ntest("quoted comma", () => assert.deepEqual(parseLine(\'a,"b,c"\'), ["a", "b,c"]));\n',
	};
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(work, name), text, { mode: name === "staging-check" ? 0o755 : 0o644 });
	for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=trial", "-c", "user.email=trial@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "start"]]) execFileSync("git", args, { cwd: work });
	return work;
}

async function run(task: number): Promise<object> {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "follow-trial-")));
	const trial = TASKS[task % TASKS.length]!;
	const work = project(dir, trial.python);
	let saves = trial.lateSaves ?? 0;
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
	const lists: unknown[] = [];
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
				if (event.method === "notify" && String(event.message).startsWith("🧭 Ready")) send({ id: "task", type: "prompt", message: trial.request });
				else if (event.method === "notify" && String(event.message).startsWith("🧭")) error = event.message;
				if (event.type === "tool_execution_start" && event.toolName === "bash") commands.push(String(event.args?.command));
				if (event.type === "message_end" && event.message?.role === "assistant" && event.message.stopReason === "stop" && saves > 0) {
					saves--;
					fs.appendFileSync(path.join(work, "csv.js"), "\n");
					commands.push("(the agent stopped; csv.js saved by someone else)");
				}
				if (event.type === "tool_execution_start" && event.toolName === "follow_through") lists.push(event.args);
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
	return {
		agent,
		task: (task % TASKS.length) + 1,
		model,
		state: follow?.state,
		reason: follow?.reason,
		steps: follow?.steps,
		ending: follow?.ending,
		sentBack: follow?.continued ?? 0,
		outcomes: follow?.outcomes,
		lists,
		commands,
		seconds: Math.round((Date.now() - now) / 1000),
		reply: reply.slice(-240),
		...(error ? { error } : {}),
		dir,
	};
}

for (let task = Number(range[1] ?? 1) - 1; task < Number(range[2]); task++) console.log(JSON.stringify(await run(task)));
process.exit(0);
