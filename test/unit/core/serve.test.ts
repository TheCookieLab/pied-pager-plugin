/** The Node.js HTTP adapter (Pi on npm), with stand-ins for Node's request and response. */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { handleNode, type HttpOptions, type NodeRequest, type NodeResponse } from "../../../core/serve";

function fakeRequest(options: { method?: string; chunks?: string[]; fail?: Error; headers?: Record<string, string> } = {}): NodeRequest {
	const emitter = new EventEmitter();
	return Object.assign(emitter, {
		headers: { host: "127.0.0.1:1", ...options.headers },
		method: options.method ?? "GET",
		url: "/v1/events",
		socket: { setTimeout: () => {}, remoteAddress: "192.168.1.5" },
		async *[Symbol.asyncIterator]() {
			for (const chunk of options.chunks ?? []) yield Buffer.from(chunk);
			if (options.fail) throw options.fail;
		},
	}) as unknown as NodeRequest;
}

function fakeResponse(options: { backpressure?: boolean } = {}) {
	const emitter = new EventEmitter();
	const written: string[] = [];
	const res = Object.assign(emitter, {
		statusCode: 200,
		headersSent: false,
		destroyed: false,
		ended: false,
		setHeader() {},
		flushHeaders() {
			res.headersSent = true;
		},
		write(chunk: Uint8Array) {
			written.push(Buffer.from(chunk).toString());
			return !options.backpressure;
		},
		end() {
			res.ended = true;
		},
		destroy() {
			res.destroyed = true;
			emitter.emit("close");
		},
		/** The client goes away. */
		hangUp() {
			res.destroyed = true;
			emitter.emit("close");
		},
	});
	return { res, written, node: res as unknown as NodeResponse };
}

function streamResponse() {
	let cancelled = false;
	let push!: (text: string) => void;
	const body = new ReadableStream<Uint8Array>({
		start: controller => (push = text => controller.enqueue(new TextEncoder().encode(text))),
		cancel: () => {
			cancelled = true;
		},
	});
	return { response: new Response(body), push: (text: string) => push(text), cancelled: () => cancelled };
}

const options = (fetch: HttpOptions["fetch"]): HttpOptions => ({ hostname: "127.0.0.1", port: 1, idleTimeoutSeconds: 30, maxBodyBytes: 64, fetch });
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

describe("Node HTTP adapter", () => {
	test("the handler learns the caller's address from the connection", async () => {
		let seen = "";
		const handler = options((_req, _keepOpen, address) => {
			seen = address;
			return new Response("ok");
		});
		await handleNode(handler, fakeRequest({ headers: { "x-forwarded-for": "10.9.9.9" } }), fakeResponse().node);
		expect(seen).toBe("192.168.1.5");
	});

	test("a body over the limit is refused with 413 before the handler sees it, whatever content-length says", async () => {
		let called = false;
		const handler = options(() => {
			called = true;
			return new Response("ok");
		});
		for (const request of [
			fakeRequest({ method: "POST", chunks: ["x".repeat(40), "x".repeat(40)] }),
			fakeRequest({ method: "POST", chunks: ["x"], headers: { "content-length": "100000" } }),
		]) {
			const { res, node } = fakeResponse();
			await handleNode(handler, request, node);
			expect(res.statusCode).toBe(413);
			expect(res.ended).toBe(true);
		}
		expect(called).toBe(false);
	});

	test("a request body that fails is closed with 400, and never rejects", async () => {
		const { res, node } = fakeResponse();
		let called = false;
		await handleNode(
			options(() => {
				called = true;
				return new Response("ok");
			}),
			fakeRequest({ method: "POST", chunks: ["{"], fail: new Error("aborted") }),
			node,
		);
		expect(called).toBe(false);
		expect(res.statusCode).toBe(400);
		expect(res.ended).toBe(true);
	});

	test("a handler that throws answers 500", async () => {
		const { res, node, written } = fakeResponse();
		await handleNode(
			options(() => {
				throw new Error("boom");
			}),
			fakeRequest(),
			node,
		);
		expect(res.statusCode).toBe(500);
		expect(written.join("")).toBe("Internal error");
	});

	test("a stream returned after the client left is cancelled at once", async () => {
		const { res, node } = fakeResponse();
		const stream = streamResponse();
		let release!: () => void;
		const pending = handleNode(
			options(() => new Promise<Response>(resolve => (release = () => resolve(stream.response)))),
			fakeRequest(),
			node,
		);
		await tick();
		res.hangUp();
		release();
		await pending;
		expect(stream.cancelled()).toBe(true);
	});

	test("an event stream stops when the client leaves", async () => {
		const { res, node, written } = fakeResponse();
		const stream = streamResponse();
		const pending = handleNode(options(() => stream.response), fakeRequest(), node);
		stream.push("event: one\n\n");
		await tick();
		expect(written).toEqual(["event: one\n\n"]);
		res.hangUp();
		await pending;
		expect(stream.cancelled()).toBe(true);
	});

	test("a stream waiting on backpressure stops when the client leaves instead of waiting for a drain", async () => {
		const { res, node } = fakeResponse({ backpressure: true });
		const stream = streamResponse();
		const pending = handleNode(options(() => stream.response), fakeRequest(), node);
		stream.push("event: one\n\n");
		await tick();
		res.hangUp();
		await pending;
		expect(stream.cancelled()).toBe(true);
	});
});
