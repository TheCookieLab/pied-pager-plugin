/**
 * A simulated iPhone for the automatic end-to-end run: it pairs with the one-time code, opens the signed
 * event stream, checks every signature the way the app does, and answers with its own P-256 key. It speaks
 * only the wire protocol, so it exercises the computer's side exactly as the app would.
 *
 * Dev-only: `dev/` is left out of the npm package.
 */
import { generateKeyPair, keyFingerprint, sha256Hex, Signer, uuidv7, verify } from "../core/crypto";
import {
	answerSigningString,
	type HostEvent,
	type PendingRequest,
	pairSigningString,
	type Receipt,
	requestSigningString,
	responseSigningString,
} from "../core/protocol";

/** The computer's certificate is self-signed for its own key; the device pins the key instead (checked below). */
function hostFetch(url: string, init: RequestInit = {}): Promise<Response> {
	return fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit);
}

export class SimDevice {
	readonly deviceId = uuidv7();
	hostPublicKey?: string;
	/** Every verified event, in order. */
	readonly events: HostEvent[] = [];
	badSignatures = 0;
	private stream?: AbortController;

	private constructor(
		readonly name: string,
		private readonly signer: Signer,
		readonly publicKey: string,
	) {}

	static async create(name = "Simulated iPhone"): Promise<SimDevice> {
		const pair = await generateKeyPair();
		return new SimDevice(name, await Signer.from(pair), pair.publicKey);
	}

	/** Pairs with a code from `/pager pair`, and checks the host key against the fingerprint the code came with. */
	async pair(baseUrl: string, hostId: string, code: string, fingerprint: string): Promise<void> {
		const proof = await this.signer.sign(pairSigningString(hostId, code, this.deviceId));
		const response = await hostFetch(`${baseUrl}/v1/pair`, {
			method: "POST",
			body: JSON.stringify({ code, deviceId: this.deviceId, deviceName: this.name, publicKey: this.publicKey, proof }),
		});
		if (!response.ok) throw new Error(`pairing failed: HTTP ${response.status} ${await response.text()}`);
		const { host } = (await response.json()) as { host: { hostPublicKey: string } };
		if (keyFingerprint(host.hostPublicKey) !== fingerprint) throw new Error("the host key doesn't match the pairing code's fingerprint");
		this.hostPublicKey = host.hostPublicKey;
	}

	async headers(method: string, pathAndQuery: string, body: string, time = Date.now()): Promise<Record<string, string>> {
		const signature = await this.signer.sign(requestSigningString(method, pathAndQuery, time, sha256Hex(body)));
		return { "x-pp-device": this.deviceId, "x-pp-time": String(time), "x-pp-signature": signature };
	}

	/** A signed call; `signed` says whether the response carried a good host signature. */
	async call(baseUrl: string, method: string, pathAndQuery: string, body = "", headers?: Record<string, string>, time = Date.now()) {
		const response = await hostFetch(baseUrl + pathAndQuery, {
			method,
			headers: headers ?? (await this.headers(method, pathAndQuery, body, time)),
			body: method === "GET" ? undefined : body,
		});
		const text = await response.text();
		const signature = response.headers.get("x-pp-host-signature") ?? "";
		const signed = this.hostPublicKey ? await verify(this.hostPublicKey, responseSigningString(time, sha256Hex(text)), signature) : false;
		let parsed: Record<string, unknown> = {};
		try {
			parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
		} catch {
			parsed = { text };
		}
		return { status: response.status, body: parsed, signed };
	}

	async submission(request: Pick<PendingRequest, "requestId" | "revision">, data: unknown, idempotencyKey = uuidv7()) {
		const dataJson = JSON.stringify(data);
		const base = { requestId: request.requestId, revision: request.revision, idempotencyKey, deviceId: this.deviceId };
		return { ...base, dataJson, signature: await this.signer.sign(answerSigningString(base, sha256Hex(dataJson))) };
	}

	async answer(baseUrl: string, request: Pick<PendingRequest, "requestId" | "revision">, data: unknown, idempotencyKey = uuidv7()): Promise<Receipt> {
		const submission = await this.submission(request, data, idempotencyKey);
		return (await this.call(baseUrl, "POST", "/v1/answers", JSON.stringify(submission))).body as unknown as Receipt;
	}

	/** Opens `GET /v1/events`; verified events collect in {@link events}. */
	async listen(baseUrl: string): Promise<void> {
		const time = Date.now();
		this.stream = new AbortController();
		const response = await hostFetch(`${baseUrl}/v1/events`, { headers: await this.headers("GET", "/v1/events", "", time), signal: this.stream.signal });
		if (!response.ok || !response.body) throw new Error(`event stream: HTTP ${response.status}`);
		void this.pump(response.body, time);
	}

	private async pump(body: ReadableStream<Uint8Array>, time: number): Promise<void> {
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
					const { payload, signature } = JSON.parse(data.slice(6)) as { payload: string; signature: string };
					if (!(await verify(this.hostPublicKey!, responseSigningString(time, sha256Hex(payload)), signature))) {
						this.badSignatures++;
						continue;
					}
					this.events.push(JSON.parse(payload) as HostEvent);
				}
			}
		} catch {}
	}

	/** The newest state of every request the stream has told this device about. */
	requests(): Map<string, PendingRequest> {
		const latest = new Map<string, PendingRequest>();
		for (const event of this.events) {
			if (event.type === "snapshot") for (const request of event.requests) latest.set(request.requestId, request);
			else if (event.type === "request" || event.type === "closed") latest.set(event.request.requestId, event.request);
		}
		return latest;
	}

	close(): void {
		this.stream?.abort();
	}
}
