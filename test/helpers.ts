/** Test helpers: temp host homes, free ports, and a device client that speaks the wire protocol. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateKeyPair, sha256Hex, Signer, uuidv7, verify } from "../core/crypto";
import {
	type AnswerSubmission,
	answerSigningString,
	type HostEvent,
	pairSigningString,
	type Receipt,
	requestSigningString,
	responseSigningString,
} from "../core/protocol";
import { HostState } from "../core/state";
import { sudoSystem } from "../core/sudo";
import type { Timing } from "../core/timing";

export const FORM = `<form>
<fieldset><legend>Which database?</legend>
<label><input type="radio" name="db" value="postgres" checked> Postgres</label>
<label><input type="radio" name="db" value="sqlite"> SQLite</label>
</fieldset>
<label>Notes <input type="text" name="notes"></label>
</form>`;

/** The host serves a self-signed certificate for its own key; `hub.test.ts` checks that key. */
export function hostFetch(url: string, init: RequestInit = {}): Promise<Response> {
	return fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit);
}

/** What a host here lists, with `extra` before the `sudo` that a Mac which can have Remote Sudo adds. */
export function hostCapabilities(...extra: string[]): string[] {
	return ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact", ...extra, ...(sudoSystem().supported ? ["sudo"] : [])];
}

/** Waits short enough that no test sits through a real second. */
export const FAST_TIMING: Timing = { pairPollMs: 10, welcomeWaitMs: 50, badgeDebounceMs: 10, listenCheckMs: 50, launchWaitMs: 400, practiceMs: 400 };

export function tempHome(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pied-pager-test-"));
}

/** A port pair (port, port + 1) nothing listens on. */
export function freePort(): number {
	for (let attempt = 0; attempt < 50; attempt++) {
		const port = 20000 + Math.floor(Math.random() * 20000) * 2;
		try {
			const a = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
			const b = Bun.serve({ hostname: "127.0.0.1", port: port + 1, fetch: () => new Response() });
			a.stop(true);
			b.stop(true);
			return port;
		} catch {}
	}
	throw new Error("No free port");
}

/** A host home on loopback with a random port. */
export async function testState(overrides: Record<string, unknown> = {}): Promise<HostState> {
	const home = tempHome();
	fs.writeFileSync(
		path.join(home, "config.json"),
		JSON.stringify({ hostName: "Test Mac", port: freePort(), listen: "loopback", answerWindowSeconds: 0, ...overrides }),
	);
	return HostState.open(home);
}

export async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error("Timed out waiting");
		await Bun.sleep(10);
	}
}

export class TestDevice {
	readonly deviceId = uuidv7();
	hostPublicKey?: string;
	private constructor(
		readonly name: string,
		readonly signer: Signer,
		readonly publicKey: string,
	) {}

	static async create(name = "Test iPhone"): Promise<TestDevice> {
		const pair = await generateKeyPair();
		return new TestDevice(name, await Signer.from(pair), pair.publicKey);
	}

	async pair(baseUrl: string, hostId: string, code: string): Promise<Response> {
		const proof = await this.signer.sign(pairSigningString(hostId, code, this.deviceId));
		const response = await hostFetch(`${baseUrl}/v1/pair`, {
			method: "POST",
			body: JSON.stringify({ code, deviceId: this.deviceId, deviceName: this.name, publicKey: this.publicKey, proof }),
		});
		if (response.ok) this.hostPublicKey = ((await response.clone().json()) as { host: { hostPublicKey: string } }).host.hostPublicKey;
		return response;
	}

	private async headers(method: string, pathAndQuery: string, body: string, time = Date.now()) {
		const signature = await this.signer.sign(requestSigningString(method, pathAndQuery, time, sha256Hex(body)));
		return { "x-pp-device": this.deviceId, "x-pp-time": String(time), "x-pp-signature": signature };
	}

	/** A signed request whose response signature is checked. */
	async call(baseUrl: string, method: string, pathAndQuery: string, body = "", time = Date.now()) {
		const response = await hostFetch(baseUrl + pathAndQuery, {
			method,
			headers: await this.headers(method, pathAndQuery, body, time),
			body: method === "GET" ? undefined : body,
		});
		const text = await response.text();
		const signature = response.headers.get("x-pp-host-signature") ?? "";
		const signed = this.hostPublicKey ? await verify(this.hostPublicKey, responseSigningString(time, sha256Hex(text)), signature) : false;
		return { status: response.status, body: JSON.parse(text) as any, signed };
	}

	async answer(baseUrl: string, requestId: string, revision: number, data: unknown, idempotencyKey = uuidv7()): Promise<Receipt> {
		const submission = await this.submission(requestId, revision, data, idempotencyKey);
		return (await this.call(baseUrl, "POST", "/v1/answers", JSON.stringify(submission))).body as Receipt;
	}

	async submission(requestId: string, revision: number, data: unknown, idempotencyKey = uuidv7()): Promise<AnswerSubmission> {
		const dataJson = JSON.stringify(data);
		const base = { requestId, revision, idempotencyKey, deviceId: this.deviceId };
		return { ...base, dataJson, signature: await this.signer.sign(answerSigningString(base, sha256Hex(dataJson))) };
	}

	/** Open `GET /v1/events`; events arrive verified in `events`. `query` is what a newer app adds (`?approvals=1`). */
	async stream(baseUrl: string, query = ""): Promise<EventStream> {
		const time = Date.now();
		const controller = new AbortController();
		const response = await hostFetch(`${baseUrl}/v1/events${query}`, { headers: await this.headers("GET", `/v1/events${query}`, "", time), signal: controller.signal });
		if (!response.ok || !response.body) throw new Error(`events: ${response.status}`);
		const stream = new EventStream(controller);
		void stream.pump(response.body, this.hostPublicKey!, time);
		return stream;
	}
}

export class EventStream {
	readonly events: HostEvent[] = [];
	ended = false;
	badSignatures = 0;
	constructor(private readonly controller: AbortController) {}

	async pump(body: ReadableStream<Uint8Array>, hostPublicKey: string, time: number): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for await (const chunk of body) {
				buffer += decoder.decode(chunk, { stream: true });
				let index: number;
				while ((index = buffer.indexOf("\n\n")) >= 0) {
					const block = buffer.slice(0, index);
					buffer = buffer.slice(index + 2);
					const data = block.split("\n").find(line => line.startsWith("data: "));
					if (!data) continue;
					const { payload, signature } = JSON.parse(data.slice(6));
					if (!(await verify(hostPublicKey, responseSigningString(time, sha256Hex(payload)), signature))) this.badSignatures++;
					this.events.push(JSON.parse(payload));
				}
			}
		} catch {}
		this.ended = true;
	}

	next(type: HostEvent["type"], after = 0): Promise<HostEvent> {
		return waitFor(() => this.events.slice(after).find(event => event.type === type));
	}

	close(): void {
		this.controller.abort();
	}
}
