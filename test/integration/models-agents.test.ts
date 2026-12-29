/**
 * Switching a session's model end to end: real Oh My Pi and Pi processes over RPC, two scripted models that
 * say which of them is talking, and a paired iPhone that may prompt.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Subprocess, spawn } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import { generateKeyPair, sha256Hex, Signer, uuidv7 } from "../../core/crypto";
import { readAudit } from "../../core/prompts";
import { type ModelsResponse, modelSigningString, promptKeySigningString, promptSigningString, type WireSession } from "../../core/protocol";
import { HostState } from "../../core/state";
import { freePort, hostFetch, TestDevice, tempHome } from "../helpers";

const ROOT = path.resolve(import.meta.dir, "../..");
const OMP_CLI = path.join(ROOT, "node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js");
const PI_CLI = path.join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

type Agent = "omp" | "pi";
type Line = Record<string, any>;

const one = { provider: "faux", id: "faux-1", name: "Faux One" };
const two = { provider: "faux", id: "faux-2", name: "Faux Two" };

class Window {
	readonly lines: Line[] = [];
	private sent = 0;
	private constructor(
		readonly child: Subprocess<"pipe", "pipe", "pipe">,
		readonly state: HostState,
		readonly phone: TestDevice,
		readonly key: Signer,
		readonly baseUrl: string,
	) {}

	static async start(agent: Agent): Promise<Window> {
		const temp = tempHome();
		const home = path.join(temp, "pied-pager");
		const work = path.join(temp, "work");
		fs.mkdirSync(home);
		fs.mkdirSync(work);
		const port = freePort();
		fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hostName: "Model Mac", port, listen: "loopback", summaries: false, prompts: true }));
		const state = await HostState.open(home);
		const phone = await TestDevice.create("Test iPhone");
		state.addDevice({ deviceId: phone.deviceId, name: phone.name, publicKey: phone.publicKey, pairedAt: new Date().toISOString() });

		const command =
			agent === "omp"
				? [process.execPath, OMP_CLI, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-lsp", "--offline", "-e", path.join(ROOT, "omp/index.ts"), "-e", path.join(ROOT, "test/integration/models-omp-model.ts"), "--model", "faux/faux-1"]
				: ["node", PI_CLI, "--mode", "rpc", "--no-session", "-e", path.join(ROOT, "pi/index.ts"), "-e", path.join(ROOT, "test/integration/models-pi-model.ts"), "--provider", "faux", "--model", "faux-1"];
		const child = spawn(command, {
			cwd: work,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, HOME: temp, PI_CODING_AGENT_DIR: path.join(temp, "agent"), PI_OFFLINE: "1", PIED_PAGER_HOME: home, PIED_PAGER_RPC_SESSIONS: "1" },
		});
		const pair = await generateKeyPair();
		const window = new Window(child, state, phone, await Signer.from(pair), `https://127.0.0.1:${port}`);
		running.push(window);
		void window.read();
		const host = await window.poll(async () => {
			const response = await hostFetch(`${window.baseUrl}/v1/host`).catch(() => undefined);
			return response?.ok ? ((await response.json()) as { hostPublicKey: string }) : undefined;
		});
		phone.hostPublicKey = host.hostPublicKey;
		// The phone's prompt key, and `/pager allow` at the computer.
		const proof = await window.key.sign(promptKeySigningString(state.config.hostId, phone.deviceId, pair.publicKey));
		expect((await phone.call(window.baseUrl, "POST", "/v1/prompt-key", JSON.stringify({ publicKey: pair.publicKey, proof }))).status).toBe(200);
		state.allowPrompts("Test iPhone", true);
		return window;
	}

	async poll<T>(check: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = await check();
			if (value !== undefined) return value;
			if (Date.now() > deadline) throw new Error(`Timed out. Last lines:\n${this.lines.slice(-8).map(line => JSON.stringify(line).slice(0, 400)).join("\n")}`);
			await Bun.sleep(50);
		}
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

	/** A prompt typed at the terminal. */
	type(message: string): void {
		this.send({ id: `p-${++this.sent}`, type: "prompt", message });
	}

	async session(): Promise<WireSession | undefined> {
		const { sessions } = (await this.phone.call(this.baseUrl, "GET", "/v1/sessions")).body as { sessions: WireSession[] };
		return sessions[0];
	}

	/** The session once it rests after a reply that holds `words`. */
	rested(words: string): Promise<WireSession> {
		return this.poll(async () => {
			const session = await this.session();
			return session?.state === "resting" && this.said(words) ? session : undefined;
		});
	}

	/** Whether the agent has said `words` (a complete reply). */
	said(words: string): boolean {
		return this.lines.some(line => line.type === "message_end" && line.message?.role === "assistant" && JSON.stringify(line.message.content).includes(words));
	}

	async models(sessionId: string): Promise<ModelsResponse> {
		return (await this.phone.call(this.baseUrl, "GET", `/v1/sessions/${encodeURIComponent(sessionId)}/models`)).body as ModelsResponse;
	}

	/** The phone switches the model, the thinking level, or both. */
	async change(sessionId: string, to: { provider?: string; modelId?: string; thinking?: string }) {
		const body = { sessionId, provider: "", modelId: "", thinking: "", ...to, idempotencyKey: uuidv7(), deviceId: this.phone.deviceId, issuedAt: Date.now() };
		const signature = await this.key.sign(modelSigningString(body));
		return (await this.phone.call(this.baseUrl, "POST", `/v1/sessions/${encodeURIComponent(sessionId)}/model`, JSON.stringify({ ...body, signature }))).body;
	}

	/** The phone sends a prompt. */
	async prompt(sessionId: string, text: string) {
		const body = { sessionId, deliverAs: "followUp" as const, idempotencyKey: uuidv7(), deviceId: this.phone.deviceId, issuedAt: Date.now() };
		const signature = await this.key.sign(promptSigningString(body, sha256Hex(text)));
		return (await this.phone.call(this.baseUrl, "POST", "/v1/prompts", JSON.stringify({ ...body, text, signature }))).body;
	}

	stop(): void {
		this.child.kill("SIGKILL");
	}
}

const running: Window[] = [];
afterEach(() => {
	for (const window of running.splice(0)) window.stop();
});

describe.each(["omp", "pi"] as const)("switching the model of a real agent (%s)", agent => {
	test("the phone sees the model, switches it, and the next prompt runs on the new one", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		const session = await window.rested("This is faux-1");
		expect(session.model).toEqual(one);
		expect(session.thinking).toBeString();
		const id = session.sessionId;

		const listed = await window.models(id);
		// Whatever else this machine is signed in to comes after the session's own provider.
		expect(listed).toMatchObject({ sessionId: id, current: one });
		expect(listed.models.slice(0, 2)).toEqual([one, two]);
		expect(listed.models.length).toBeLessThanOrEqual(200);
		expect(listed.thinkingLevels).toContain("high");

		expect(await window.change(id, { provider: "faux", modelId: "faux-2" })).toMatchObject({ status: "switched", sessionId: id, model: two });
		expect(window.lines.some(line => line.method === "notify" && String(line.message).startsWith("📟 Test iPhone switched the model to Faux Two"))).toBe(true);
		expect((await window.session())?.model).toEqual(two);
		expect(await window.prompt(id, "And now?")).toMatchObject({ status: "started" });
		await window.rested("This is faux-2");

		// A model the agent doesn't have changes nothing.
		expect(await window.change(id, { provider: "faux", modelId: "faux-9" })).toEqual({ status: "rejected", sessionId: id, reason: "unknown_model" });
		expect((await window.session())?.model).toEqual(two);
		expect(readAudit(window.state.home, 10).filter(entry => entry.kind === "model").map(entry => [entry.outcome, entry.model])).toEqual([
			["unknown_model", "faux/faux-9"],
			["switched", "faux/faux-2"],
		]);
	}, 90_000);

	test("the thinking level changes alone, and the model's own limits decide where it lands", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		const { sessionId: id } = await window.rested("This is faux-1");
		expect(await window.change(id, { thinking: "high" })).toMatchObject({ status: "switched", model: one, thinking: "high" });
		expect(await window.session()).toMatchObject({ model: one, thinking: "high" });
		expect(await window.change(id, { thinking: "low" })).toMatchObject({ status: "switched", model: one, thinking: "low" });
		expect(window.lines.some(line => line.method === "notify" && line.message === "📟 Test iPhone set thinking to low.")).toBe(true);
		// The second model doesn't reason, so it offers nothing to pick.
		expect(await window.change(id, { provider: "faux", modelId: "faux-2" })).toMatchObject({ status: "switched", model: two });
		expect((await window.models(id)).thinkingLevels.length).toBeLessThanOrEqual(1);
	}, 90_000);

	test("a switch during a run takes effect at once: the run's next step uses the new model", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		const { sessionId: id } = await window.rested("This is faux-1");
		window.type("A slow one");
		await window.poll(async () => ((await window.session())?.state === "working" && window.lines.some(line => line.type === "tool_execution_start") ? true : undefined));
		expect(await window.change(id, { provider: "faux", modelId: "faux-2" })).toMatchObject({ status: "switched", model: two });
		expect(await window.session()).toMatchObject({ state: "working", model: two });
		await window.rested("This is faux-2");
	}, 90_000);

	test("a change made at the keyboard reaches the phone", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		await window.rested("This is faux-1");
		window.send({ id: "desk", type: "set_model", provider: "faux", modelId: "faux-2" });
		await window.poll(async () => ((await window.session())?.model?.id === "faux-2" ? true : undefined));
	}, 90_000);
});
