/**
 * End to end against a real Oh My Pi: `omp --mode rpc`, loading Pied Pager the way Oh My Pi loads any
 * extension, with a scripted model that runs one shell command. Oh My Pi's own approval gate decides
 * whether that command asks first (`tools.approvalMode`). This test plays both the RPC client (the
 * terminal, where an approval is a menu) and a paired iPhone.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Subprocess, spawn } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HostEvent, PendingRequest } from "../../core/protocol";
import { HostState } from "../../core/state";
import { type EventStream, freePort, hostFetch, TestDevice, tempHome, waitFor } from "../helpers";
import { FAUX_COMMAND } from "./omp-faux-model";

const ROOT = path.resolve(import.meta.dir, "../..");
const OMP_CLI = path.join(ROOT, "node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js");
/** What the scripted command prints when it really runs. */
const RAN = "pied-pager-approval-ran";

type Line = Record<string, any>;

class OmpProcess {
	readonly lines: Line[] = [];
	private constructor(
		readonly child: Subprocess<"pipe", "pipe", "pipe">,
		readonly port: number,
		readonly home: string,
	) {}

	/** Start Oh My Pi with one phone already paired. `approvalMode` undefined leaves Oh My Pi's default. */
	static async start(approvalMode?: "always-ask"): Promise<{ omp: OmpProcess; phone: TestDevice; baseUrl: string; state: HostState }> {
		const temp = tempHome();
		const home = path.join(temp, "pied-pager");
		const work = path.join(temp, "work");
		fs.mkdirSync(home);
		fs.mkdirSync(work);
		const port = freePort();
		fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hostName: "OMP Test Mac", port, listen: "loopback" }));
		const state = await HostState.open(home);
		const phone = await TestDevice.create("Test iPhone");
		state.addDevice({ deviceId: phone.deviceId, name: phone.name, publicKey: phone.publicKey, pairedAt: new Date().toISOString() });

		const overlay = path.join(temp, "overlay.yml");
		if (approvalMode) fs.writeFileSync(overlay, `tools:\n  approvalMode: ${approvalMode}\n`);
		const child = spawn(
			[
				process.execPath,
				OMP_CLI,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"--no-skills",
				"--no-lsp",
				"--offline",
				...(approvalMode ? ["--config", overlay] : []),
				"-e",
				path.join(ROOT, "omp/index.ts"),
				"-e",
				path.join(ROOT, "test/integration/omp-faux-model.ts"),
				"--model",
				"faux/faux-1",
			],
			{ cwd: work, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: temp, PIED_PAGER_HOME: home } },
		);
		const omp = new OmpProcess(child, port, home);
		running.push(omp);
		void omp.read();
		await omp.find(line => line.type === "ready", 30_000);
		// A paired device makes the window serve devices as it starts.
		const baseUrl = `https://127.0.0.1:${port}`;
		const host = await waitFor(() => {
			void omp.fetchHost(baseUrl);
			return omp.host;
		}, 20_000);
		phone.hostPublicKey = host.hostPublicKey;
		return { omp, phone, baseUrl, state };
	}

	host?: { hostPublicKey: string; remoteApprovals: boolean; capabilities: string[] };
	private fetching = false;
	async fetchHost(baseUrl: string): Promise<void> {
		if (this.fetching) return;
		this.fetching = true;
		try {
			const response = await hostFetch(`${baseUrl}/v1/host`);
			if (response.ok) this.host = (await response.json()) as OmpProcess["host"];
		} catch {
		} finally {
			this.fetching = false;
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

	find(match: (line: Line) => boolean, timeoutMs = 20_000): Promise<Line> {
		return waitFor(() => this.lines.find(match), timeoutMs);
	}

	/** The approval menu Oh My Pi shows in the terminal. */
	menu(): Promise<Line> {
		return this.find(line => line.type === "extension_ui_request" && line.method === "select" && line.approval === true);
	}

	/** What the `bash` call came back with. */
	async toolResult(): Promise<{ text: string; isError: boolean }> {
		const end = await this.find(line => line.type === "tool_execution_end" && line.toolName === "bash");
		return { text: (end.result?.content ?? []).map((part: { text?: string }) => part.text ?? "").join(""), isError: end.isError === true };
	}

	stop(): void {
		this.child.kill();
	}
}

const running: OmpProcess[] = [];
const streams: EventStream[] = [];
afterEach(() => {
	for (const stream of streams.splice(0)) stream.close();
	for (const omp of running.splice(0)) omp.stop();
});

async function listen(phone: TestDevice, baseUrl: string) {
	const stream = await phone.stream(baseUrl, "?approvals=1");
	streams.push(stream);
	await stream.next("snapshot");
	return stream;
}

function permissionRequest(stream: EventStream) {
	return waitFor(() => {
		const event = stream.events.find(found => found.type === "request" && found.request.kind === "permission");
		return event?.type === "request" ? event.request : undefined;
	}, 20_000);
}

function closed(stream: EventStream, requestId: string) {
	return waitFor(() => {
		const event = stream.events.find(found => found.type === "closed" && found.request.requestId === requestId);
		return event?.type === "closed" ? event.request : undefined;
	}, 20_000);
}

describe("a real Oh My Pi asking before a shell command", () => {
	test("approve it from the phone: the terminal's menu closes and the command runs", async () => {
		const { omp, phone, baseUrl } = await OmpProcess.start("always-ask");
		expect(omp.host).toMatchObject({ remoteApprovals: true, capabilities: ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact", "approvals"] });
		const stream = await listen(phone, baseUrl);
		omp.send({ id: "go", type: "prompt", message: "Run it" });

		const menu = await omp.menu();
		const request = (await permissionRequest(stream)) as PendingRequest;
		// The phone shows what the terminal shows: the same heading, command and choices.
		const permission = request.permission!;
		expect(menu.title.split("\n")).toEqual([permission.title, ...permission.lines]);
		expect(permission.tool).toBe("bash");
		expect(permission.lines).toEqual([`Command: ${FAUX_COMMAND}`]);
		expect(permission.choices.map(choice => choice.label)).toEqual(menu.options);
		expect(permission.choices.map(choice => choice.id)).toEqual(["once", "session", "deny"]);
		expect(request.origin).toMatchObject({ hostName: "OMP Test Mac", project: "work", subagent: false });

		const receipt = await phone.answer(baseUrl, request.requestId, request.revision, { choice: "once" });
		expect(receipt).toMatchObject({ status: "accepted", acceptedBy: { kind: "device", deviceName: "Test iPhone" } });
		// Oh My Pi takes its menu down, says who answered, and runs the command.
		await omp.find(line => line.type === "extension_ui_request" && line.method === "cancel" && line.targetId === menu.id);
		await omp.find(line => line.method === "notify" && line.message === "📟 Approve on Test iPhone. Off it goes!");
		const result = await omp.toolResult();
		expect(result.isError).toBe(false);
		expect(result.text).toContain(RAN);
		expect(await closed(stream, request.requestId)).toMatchObject({ state: "accepted", acceptedBy: { kind: "device" } });
		expect(stream.badSignatures).toBe(0);
	}, 60_000);

	test("deny it from the phone: the command never runs", async () => {
		const { omp, phone, baseUrl, state } = await OmpProcess.start("always-ask");
		const stream = await listen(phone, baseUrl);
		omp.send({ id: "go", type: "prompt", message: "Run it" });
		const request = await permissionRequest(stream);
		expect((await phone.answer(baseUrl, request.requestId, 1, { choice: "deny" })).status).toBe("accepted");
		const result = await omp.toolResult();
		expect(result.isError).toBe(true);
		expect(result.text).not.toContain(RAN);
		await omp.find(line => line.method === "notify" && line.message === "📟 Deny on Test iPhone. That one stays put.");
		// The audit log names the tool and the choice, not the command.
		const audit = await waitFor(() => {
			try {
				return fs.readFileSync(path.join(state.home, "audit.jsonl"), "utf8");
			} catch {
				return undefined;
			}
		});
		expect(JSON.parse(audit.trim())).toMatchObject({ kind: "approval", device: "Test iPhone", tool: "bash", choice: "Deny", outcome: "denied", project: "work" });
		expect(audit).not.toContain("echo");
	}, 60_000);

	test("answer it at the terminal with the phone's card open: the card closes and a late tap is refused", async () => {
		const { omp, phone, baseUrl } = await OmpProcess.start("always-ask");
		const stream = await listen(phone, baseUrl);
		omp.send({ id: "go", type: "prompt", message: "Run it" });
		const menu = await omp.menu();
		const request = await permissionRequest(stream);
		omp.send({ type: "extension_ui_response", id: menu.id, value: "Approve" });
		expect((await omp.toolResult()).text).toContain(RAN);
		expect(await closed(stream, request.requestId)).toMatchObject({ state: "accepted", acceptedBy: { kind: "local", hostName: "OMP Test Mac" } });
		expect(await phone.answer(baseUrl, request.requestId, 1, { choice: "deny" })).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(omp.lines.some(line => line.method === "notify" && String(line.message).startsWith("📟"))).toBe(false);
	}, 60_000);

	test("in Oh My Pi's default mode nothing asks and nothing reaches the phone", async () => {
		const { omp, phone, baseUrl } = await OmpProcess.start();
		const stream = await listen(phone, baseUrl);
		omp.send({ id: "go", type: "prompt", message: "Run it" });
		const result = await omp.toolResult();
		expect(result.isError).toBe(false);
		expect(result.text).toContain(RAN);
		await omp.find(line => line.type === "agent_end");
		expect(omp.lines.some(line => line.type === "extension_ui_request" && line.method === "select")).toBe(false);
		const kinds = stream.events.filter((event): event is Extract<HostEvent, { type: "request" }> => event.type === "request").map(event => event.request.kind);
		expect(kinds).toEqual([]);
		expect((await phone.call(baseUrl, "GET", "/v1/requests?approvals=1")).body.requests).toEqual([]);
	}, 60_000);
});
