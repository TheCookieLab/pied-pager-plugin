/**
 * The two servers a leading process runs, on whichever runtime hosts the agent: Bun (Oh My Pi, and
 * Pi's standalone binary) or Node.js (Pi installed from npm). Both runtimes get the same behavior; the
 * hub only sees {@link serveHttp} and {@link serveAgent}.
 */
import type * as http from "node:http";
import { loadDependency } from "./deps";

export interface Served {
	stop(): void;
}

export interface HttpOptions {
	hostname: string;
	port: number;
	tls?: { cert: string; key: string };
	/** Close connections idle this long. */
	idleTimeoutSeconds: number;
	/** Refuse request bodies larger than this (413) before reading them into memory. */
	maxBodyBytes: number;
	/**
	 * Answer one request. `keepOpen()` lifts the idle timeout for a long-lived response (event streams);
	 * `address` is the caller's IP address, from the connection itself.
	 */
	fetch(req: Request, keepOpen: () => void, address: string): Response | Promise<Response>;
}

export interface AgentPeer<D> {
	data: D;
	send(text: string): void;
	close(code: number, reason: string): void;
}

export interface AgentOptions<D> {
	hostname: string;
	port: number;
	data(): D;
	message(peer: AgentPeer<D>, text: string): void;
	close(peer: AgentPeer<D>): void;
}

/** Packages loaded on first use. Tests swap one out to act as a folder where `bun install` never ran. */
export const optionalModules = { ws: () => import("ws") };

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** Serve HTTP(S). Rejects when the address cannot be bound. */
export async function serveHttp(options: HttpOptions): Promise<Served> {
	if (isBun && !process.env.PIED_PAGER_NODE_SERVERS) {
		const server = Bun.serve({
			hostname: options.hostname,
			port: options.port,
			tls: options.tls,
			idleTimeout: options.idleTimeoutSeconds,
			maxRequestBodySize: options.maxBodyBytes,
			fetch: (req, server) => options.fetch(req, () => server.timeout(req, 0), server.requestIP(req)?.address ?? ""),
		});
		return { stop: () => server.stop(true) };
	}
	return nodeHttp(options);
}

/** Serve the loopback WebSocket followers connect to. Rejects when the port is taken (another process leads). */
export async function serveAgent<D>(options: AgentOptions<D>): Promise<Served> {
	if (isBun && !process.env.PIED_PAGER_NODE_SERVERS) {
		const peers = new WeakMap<object, AgentPeer<D>>();
		type Socket = Bun.ServerWebSocket<{ data: D }>;
		const peer = (socket: Socket): AgentPeer<D> => {
			let found = peers.get(socket);
			if (!found) {
				found = {
					data: socket.data.data,
					send: text => socket.send(text),
					close: (code, reason) => socket.close(code, reason),
				};
				peers.set(socket, found);
			}
			return found;
		};
		const server = Bun.serve<{ data: D }>({
			hostname: options.hostname,
			port: options.port,
			fetch: (req, server) =>
				server.upgrade(req, { data: { data: options.data() } }) ? undefined : new Response("Upgrade required", { status: 426 }),
			websocket: {
				message: (socket, raw) => options.message(peer(socket), String(raw)),
				close: socket => options.close(peer(socket)),
			},
		});
		return { stop: () => server.stop(true) };
	}
	return nodeAgent(options);
}

// ---------------------------------------------------------------------------------------------
// Node.js

function listen(server: http.Server, hostname: string, port: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const fail = (error: Error) => reject(error);
		server.once("error", fail);
		server.listen(port, hostname, () => {
			server.off("error", fail);
			resolve();
		});
	});
}

async function nodeHttp(options: HttpOptions): Promise<Served> {
	const handler = (req: http.IncomingMessage, res: http.ServerResponse) =>
		// handleNode contains its own failures; this catch is only a last line of defense for the agent process.
		void handleNode(options, req, res).catch(() => res.destroy());
	const server: http.Server = options.tls
		? (await import("node:https")).createServer({ cert: options.tls.cert, key: options.tls.key }, handler)
		: (await import("node:http")).createServer(handler);
	server.setTimeout(options.idleTimeoutSeconds * 1000, socket => socket.destroy());
	server.keepAliveTimeout = options.idleTimeoutSeconds * 1000;
	await listen(server, options.hostname, options.port);
	return {
		stop: () => {
			server.close();
			server.closeAllConnections();
		},
	};
}

/** The parts of a Node request and response {@link handleNode} uses, so tests can stand in for them. */
export type NodeRequest = Pick<http.IncomingMessage, "headers" | "method" | "url" | "on"> &
	AsyncIterable<unknown> & { socket: { setTimeout(ms: number): unknown; remoteAddress?: string } };
export type NodeResponse = Pick<
	http.ServerResponse,
	"statusCode" | "headersSent" | "destroyed" | "setHeader" | "flushHeaders" | "write" | "end" | "destroy" | "once" | "off"
>;

/**
 * Answer one Node request through `options.fetch`. Never rejects: a request that fails anywhere (its
 * body stream errors, the handler throws, the client goes away) is closed here, so nothing reaches
 * the agent's process-wide error handlers. A response whose client left stops its body stream at once.
 */
/** A request body over {@link HttpOptions.maxBodyBytes}. */
class BodyTooLarge extends Error {}

export async function handleNode(options: HttpOptions, req: NodeRequest, res: NodeResponse): Promise<void> {
	// Watch for the client leaving from the start, so a stream returned after it left is still stopped.
	let closed = false;
	let onClose: (() => void) | undefined;
	const closedNow = () => {
		closed = true;
		onClose?.();
	};
	res.once("close", closedNow);
	res.once("error", closedNow);
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		const request = await toRequest(options, req);
		let response: Response;
		try {
			response = await options.fetch(request, () => req.socket.setTimeout(0), req.socket.remoteAddress ?? "");
		} catch {
			response = new Response("Internal error", { status: 500 });
		}
		if (closed || res.destroyed) {
			await response.body?.cancel().catch(() => {});
			return;
		}
		res.statusCode = response.status;
		response.headers.forEach((value, name) => res.setHeader(name, value));
		if (!response.body) {
			res.end();
			return;
		}
		res.flushHeaders();
		reader = response.body.getReader();
		const stop = reader;
		onClose = () => void stop.cancel().catch(() => {});
		for (;;) {
			const { done, value } = await reader.read();
			if (done || closed) break;
			if (!res.write(value)) {
				// Settle on close as well as drain: a destroyed response never drains.
				await new Promise<void>(resolve => {
					const settle = () => {
						res.off("drain", settle);
						res.off("close", settle);
						resolve();
					};
					res.once("drain", settle);
					res.once("close", settle);
					if (closed || res.destroyed) settle();
				});
				if (closed || res.destroyed) break;
			}
		}
		if (!closed) res.end();
	} catch (error) {
		if (!res.headersSent && !closed) {
			res.statusCode = error instanceof BodyTooLarge ? 413 : 400;
			res.end();
		} else res.destroy();
	} finally {
		if (closed || res.destroyed) await reader?.cancel().catch(() => {});
		res.off("close", closedNow);
		res.off("error", closedNow);
	}
}

async function toRequest(options: HttpOptions, req: NodeRequest): Promise<Request> {
	const scheme = options.tls ? "https" : "http";
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
	}
	const method = req.method ?? "GET";
	let body: Uint8Array<ArrayBuffer> | undefined;
	if (method !== "GET" && method !== "HEAD") {
		// Unpaired callers can reach this, so never buffer more than the limit, whatever content-length says.
		if (Number(req.headers["content-length"] ?? 0) > options.maxBodyBytes) throw new BodyTooLarge();
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			size += (chunk as Buffer).length;
			if (size > options.maxBodyBytes) throw new BodyTooLarge();
			chunks.push(chunk as Buffer);
		}
		body = new Uint8Array(Buffer.concat(chunks));
	}
	return new Request(`${scheme}://${req.headers.host ?? `${options.hostname}:${options.port}`}${req.url ?? "/"}`, {
		method,
		headers,
		body,
	});
}

async function nodeAgent<D>(options: AgentOptions<D>): Promise<Served> {
	const { WebSocketServer } = await loadDependency("ws", optionalModules.ws);
	const server = new WebSocketServer({ host: options.hostname, port: options.port });
	await new Promise<void>((resolve, reject) => {
		server.once("listening", resolve);
		server.once("error", reject);
	});
	server.on("connection", socket => {
		const peer: AgentPeer<D> = {
			data: options.data(),
			send: text => socket.send(text),
			close: (code, reason) => socket.close(code, reason),
		};
		socket.on("message", raw => options.message(peer, String(raw)));
		socket.on("close", () => options.close(peer));
	});
	return {
		stop: () => {
			for (const client of server.clients) client.terminate();
			server.close();
		},
	};
}
