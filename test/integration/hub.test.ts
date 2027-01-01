import { afterEach, describe, expect, test } from "bun:test";
import * as net from "node:net";
import * as tls from "node:tls";
import { parseAsk } from "../../omp/form";
import { PagerCommands } from "../../core/commands";
import { Bridge, ipv4Addresses, isTailscaleAddress, isVirtualInterface, listenPlan } from "../../core/hub";
import { PAIRING_TRIES } from "../../core/pairing";
import { PRACTICE_NOTE } from "../../core/practice";
import { RequestBook } from "../../core/requests";
import { HostState } from "../../core/state";
import { FAST_TIMING, FORM, hostFetch, TestDevice, testState, waitFor } from "../helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function omp(state: HostState) {
	// A second "process" shares the home folder but has its own book and bridge.
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const bridge = await Bridge.create(own, book, { timing: FAST_TIMING });
	cleanup.push(() => bridge.stop());
	await bridge.start();
	const answers: unknown[] = [];
	const ask = (sessionId: string) =>
		book.publish(
			{ question: parseAsk(FORM)!, toolCallId: "t", sessionId, project: "proj", subagent: false, expiresAt: null },
			answer => answers.push(answer.data),
		);
	return { state: own, book, bridge, ask, answers };
}

async function pairedDevice(state: HostState, base: string) {
	const device = await TestDevice.create();
	const { code } = state.createPairingCode();
	const response = await device.pair(base, state.config.hostId, code);
	expect(response.status).toBe(200);
	return device;
}

describe("listen plan", () => {
	test("auto prefers Tailscale and falls back to loopback with a note", () => {
		expect(isTailscaleAddress("100.101.1.2")).toBe(true);
		expect(isTailscaleAddress("100.200.1.2")).toBe(false);
		expect(listenPlan({ listen: "auto", port: 1 }, ["192.168.1.5", "100.70.0.1"])).toEqual({
			hosts: ["100.70.0.1"],
			urls: ["https://100.70.0.1:1"],
		});
		const fallback = listenPlan({ listen: "auto", port: 1 }, ["192.168.1.5"]);
		expect(fallback.hosts).toEqual(["127.0.0.1"]);
		expect(fallback.note).toContain("Tailscale");
		expect(listenPlan({ listen: "tailscale", port: 1 }, []).hosts).toEqual([]);
		expect(listenPlan({ listen: "lan", port: 1 }, ["192.168.1.5", "100.70.0.1"]).urls).toEqual([
			"https://100.70.0.1:1",
			"https://192.168.1.5:1",
		]);
	});
});

describe("addresses", () => {
	const entry = (address: string, internal = false) =>
		({ address, family: "IPv4", internal, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null }) as const;

	test("leaves out loopback and container bridges, so a pairing code offers only reachable addresses", () => {
		expect(
			ipv4Addresses({
				lo: [entry("127.0.0.1", true)],
				enp2s0: [entry("192.168.1.197")],
				docker0: [entry("172.17.0.1")],
				"br-3f2a9c1d0e4b": [entry("172.18.0.1")],
				veth12ab: [entry("169.254.1.1")],
				virbr0: [entry("192.168.122.1")],
				tailscale0: [entry("100.70.0.1")],
				en0: [entry("10.0.0.4")],
				bridge100: [entry("192.168.64.1")],
			}),
		).toEqual(["192.168.1.197", "100.70.0.1", "10.0.0.4"]);
	});

	test("knows a bridge from a real network by its name", () => {
		for (const name of ["docker0", "br-3f2a9c1d0e4b", "veth9c1", "virbr0", "podman1", "cni0", "lxdbr0", "vboxnet0", "vmnet8", "bridge100"]) {
			expect(isVirtualInterface(name)).toBe(true);
		}
		for (const name of ["eth0", "enp2s0", "en0", "wlan0", "wlp3s0", "tailscale0", "utun4", "bridge0"]) {
			expect(isVirtualInterface(name)).toBe(false);
		}
	});
});

describe("hub", () => {
	test("pairs a device, streams requests and accepts its answer", async () => {
		const state = await testState();
		const leader = await omp(state);
		expect(leader.bridge.status().role).toBe("leader");
		const base = leader.bridge.urls()[0]!;

		const host = await hostFetch(`${base}/v1/host`).then(response => response.json());
		expect(host).toMatchObject({ hostName: "Test Mac", remoteApprovals: false, protocol: 1 });

		// Devices pin the host key, so the TLS certificate must carry exactly that key.
		const url = new URL(base);
		expect(url.protocol).toBe("https:");
		const served = await new Promise<Buffer>((resolve, reject) => {
			const socket = tls.connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: false }, () => {
				const spki = socket.getPeerX509Certificate()!.publicKey.export({ type: "spki", format: "der" }) as Buffer;
				socket.end();
				resolve(spki.subarray(spki.length - 65));
			});
			socket.on("error", reject);
		});
		expect(served.toString("base64")).toBe(host.hostPublicKey);

		const device = await pairedDevice(state, base);
		expect(leader.state.devices().map(paired => paired.name)).toEqual(["Test iPhone"]);

		const stream = await device.stream(base);
		cleanup.push(() => stream.close());
		// The computer's own clock comes along, on the stream and on a single look: a sudo's time limit goes by it.
		const snapshot = await stream.next("snapshot");
		if (snapshot.type !== "snapshot") throw new Error("expected a snapshot");
		expect(Math.abs(snapshot.hostTime - Date.now())).toBeLessThan(30_000);
		const request = leader.ask("s1");
		const event = await stream.next("request");
		expect(event).toMatchObject({ type: "request", request: { requestId: request.requestId, origin: { project: "proj" } } });

		const list = await device.call(base, "GET", "/v1/requests");
		expect(list.status).toBe(200);
		expect(list.signed).toBe(true);
		expect(Math.abs(list.body.hostTime - Date.now())).toBeLessThan(30_000);
		expect(list.body.requests).toHaveLength(1);

		const receipt = await device.answer(base, request.requestId, 1, { db: "sqlite" }, "answer-key");
		expect(receipt.status).toBe("accepted");
		expect(leader.answers).toEqual([{ db: "sqlite", notes: "" }]);
		await stream.next("closed");

		// The request is closed, but a retry with the same key (a lost response) gets the same receipt.
		expect(await device.answer(base, request.requestId, 1, { db: "sqlite" }, "answer-key")).toEqual(receipt);
		const other = await device.answer(base, request.requestId, 1, { db: "postgres" });
		expect(other).toMatchObject({ status: "rejected" });
		expect(other.status === "rejected" && other.reason).not.toBe("unknown_request");
		expect(stream.badSignatures).toBe(0);
	});

	test("a paired device can get a fresh code to pair its watch", async () => {
		const state = await testState();
		const leader = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const phone = await pairedDevice(state, base);

		const offer = await phone.call(base, "POST", "/v1/pairing-codes");
		expect(offer.status).toBe(200);
		expect(offer.signed).toBe(true);
		expect(offer.body).toMatchObject({ hostId: state.config.hostId, urls: [base], keyFingerprint: leader.bridge.keyFingerprint });

		const watch = await TestDevice.create("Test Watch");
		expect((await watch.pair(base, state.config.hostId, offer.body.code)).status).toBe(200);
		expect(leader.state.devices().map(paired => paired.name)).toEqual(["Test iPhone", "Test Watch"]);
		// One use only.
		expect((await (await TestDevice.create()).pair(base, state.config.hostId, offer.body.code)).status).toBe(403);
		// Strangers cannot mint codes.
		expect((await (await TestDevice.create()).call(base, "POST", "/v1/pairing-codes")).status).toBe(401);
	});

	test("refuses bad codes, unsigned calls, stale clocks and unknown devices", async () => {
		const state = await testState();
		const leader = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const stranger = await TestDevice.create();
		expect((await stranger.pair(base, state.config.hostId, "AAAA-AAAA")).status).toBe(403);
		expect((await stranger.call(base, "GET", "/v1/requests")).status).toBe(401);

		const device = await pairedDevice(state, base);
		expect((await device.call(base, "GET", "/v1/requests", "", Date.now() - 10 * 60 * 1000)).body.error).toBe("clock_skew");
		const forged = await hostFetch(`${base}/v1/requests`, {
			headers: { "x-pp-device": device.deviceId, "x-pp-time": String(Date.now()), "x-pp-signature": "AAAA" },
		});
		expect(forged.status).toBe(401);
		expect((await device.call(base, "GET", "/v1/nope")).status).toBe(404);
	});

	test("wrong codes hold back whoever sends them and leave an open code usable", async () => {
		const state = await testState();
		const leader = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const { code } = state.createPairingCode();
		const stranger = await TestDevice.create();
		for (let miss = 0; miss < PAIRING_TRIES; miss++) expect((await stranger.pair(base, state.config.hostId, "AAAA-AAAA")).status).toBe(403);
		// Held back whatever it sends, so a right guess after too many wrong ones doesn't pair either.
		const held = await stranger.pair(base, state.config.hostId, code);
		expect(held.status).toBe(429);
		expect(Number(held.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(((await held.json()) as { error: string }).error).toBe("too_many_tries");
		expect(leader.state.devices()).toEqual([]);
		expect(state.consumePairingCode(code)).toBe(true);
	});

	test("a pairing proof must match the code", async () => {
		const state = await testState();
		const leader = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const device = await TestDevice.create();
		const { code } = state.createPairingCode();
		const proof = await device.signer.sign("wrong");
		const response = await hostFetch(`${base}/v1/pair`, {
			method: "POST",
			body: JSON.stringify({ code, deviceId: device.deviceId, deviceName: "x", publicKey: device.publicKey, proof }),
		});
		expect(response.status).toBe(403);
		expect(state.devices()).toEqual([]);
	});

	test("followers relay their requests and answers through the leader", async () => {
		const state = await testState();
		const leader = await omp(state);
		const follower = await omp(state);
		expect(follower.bridge.status().role).toBe("follower");
		const base = leader.bridge.urls()[0]!;
		// A follower's pairing code must name where the leader really listens.
		expect(follower.bridge.urls()).toEqual(leader.bridge.urls());
		const device = await pairedDevice(state, base);
		const stream = await device.stream(base);
		cleanup.push(() => stream.close());

		// Each ask and /pager command calls start(); a connected bridge keeps its one connection.
		const socket = (follower.bridge as unknown as { socket?: WebSocket }).socket;
		await Promise.all([follower.bridge.start(), follower.bridge.start(), leader.bridge.start()]);
		expect((follower.bridge as unknown as { socket?: WebSocket }).socket).toBe(socket);
		expect(leader.bridge.status().role).toBe("leader");

		const request = follower.ask("other-session");
		await waitFor(() => stream.events.find(event => event.type === "request" && event.request.requestId === request.requestId));
		const receipt = await device.answer(base, request.requestId, 1, { db: "sqlite" }, "follower-key");
		expect(receipt.status).toBe("accepted");
		expect(follower.answers).toEqual([{ db: "sqlite", notes: "" }]);
		expect(leader.answers).toEqual([]);

		// A retry after a lost response still reaches the follower's stored receipt.
		const retry = await device.answer(base, request.requestId, 1, { db: "sqlite" }, "follower-key");
		expect(retry).toEqual(receipt);
	});

	test("/pager try from any window: the practice question reaches a device marked as practice, and one answer counts", async () => {
		const state = await testState();
		const leader = await omp(state);
		const follower = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const phone = await pairedDevice(state, base);
		const watch = await TestDevice.create("Apple Watch");
		expect((await watch.pair(base, state.config.hostId, state.createPairingCode().code)).status).toBe(200);
		const stream = await phone.stream(base);
		cleanup.push(() => stream.close());
		await stream.next("snapshot");

		// Typed in the window that doesn't serve devices: it travels like any of that window's questions.
		const commands = new PagerCommands(follower.state, follower.book, follower.bridge, FAST_TIMING);
		cleanup.push(() => commands.dispose());
		const notes: string[] = [];
		const panels = new Map<string, readonly string[]>();
		const ui = { notify: (text: string) => void notes.push(text), setPanel: (key: string, lines: readonly string[] | undefined) => void (lines ? panels.set(key, lines) : panels.delete(key)) };
		await commands.run("try", { ui });
		const event = await stream.next("request");
		expect(event).toMatchObject({ type: "request", request: { practice: true, state: "open", expiresAt: null, origin: { project: "Practice", subagent: false } } });
		const request = event.type === "request" ? event.request : expect.unreachable();
		expect(request.form.fields).toHaveLength(1);
		// Its background says what it is, so an app from before `practice` explains it too.
		expect(request.form.context).toEqual([PRACTICE_NOTE]);
		expect(panels.get("pied-pager-practice")![0]).toContain("Tea or coffee?");
		// A real question asked meanwhile is untouched by it, and it by the question.
		const real = follower.ask("s1");
		await waitFor(() => stream.events.find(sent => sent.type === "request" && sent.request.requestId === real.requestId));

		// Phone and Watch answer at once: exactly one is accepted, and a replay gets the same receipt.
		const [first, second] = await Promise.all([phone.answer(base, request.requestId, 1, { drink: "tea" }, "phone-key"), watch.answer(base, request.requestId, 1, { drink: "coffee" }, "watch-key")]);
		expect([first.status, second.status].sort()).toEqual(["accepted", "rejected"]);
		const [winner, key, word] = first.status === "accepted" ? [phone, "phone-key", "Tea"] : [watch, "watch-key", "Coffee"];
		await waitFor(() => notes.length === 1);
		expect(notes[0]).toContain(`${word} it is, answered on ${winner.name}.`);
		expect(panels.has("pied-pager-practice")).toBe(false);
		expect(await winner.answer(base, request.requestId, 1, { drink: word.toLowerCase() }, key)).toEqual(first.status === "accepted" ? first : second);
		expect(await phone.answer(base, request.requestId, 1, { drink: "coffee" })).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(notes).toHaveLength(1);
		// Nothing reached an agent, the real question still waits, and no device gained the right to send prompts.
		expect(follower.answers).toEqual([]);
		expect(follower.book.open().map(open => open.requestId)).toEqual([real.requestId]);
		expect(state.devices().every(device => !device.prompts?.allowed)).toBe(true);
		expect(stream.badSignatures).toBe(0);
	});

	test("a leader too old to send a welcome is named, not guessed past", async () => {
		const state = await testState();
		// What a pre-HTTPS leader does: accept the hello and say nothing.
		const old = Bun.serve({
			hostname: "127.0.0.1",
			port: state.config.port + 1,
			fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("", { status: 426 })),
			websocket: { message: () => {} },
		});
		cleanup.push(() => old.stop(true));
		const follower = await omp(state);
		const status = follower.bridge.status();
		expect(status.role).toBe("follower");
		expect(follower.bridge.urls()).toEqual([]);
		if (status.role === "follower") expect(status.note).toContain("older Pied Pager");
	});

	test("a program squatting on the agent port learns neither the token nor any question", async () => {
		const state = await testState();
		const heard: string[] = [];
		// Holds the port and answers hellos with a challenge it can't prove, then waits to be told things.
		const squatter = Bun.serve({
			hostname: "127.0.0.1",
			port: state.config.port + 1,
			fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("", { status: 426 })),
			websocket: {
				message: (ws, raw) => {
					heard.push(String(raw));
					ws.send(JSON.stringify({ type: "challenge", nonce: "n".repeat(43), proof: "forged" }));
				},
			},
		});
		cleanup.push(() => squatter.stop(true));
		const follower = await omp(state);
		follower.ask("secret-session");
		await new Promise(resolve => setTimeout(resolve, 200));
		expect(heard.length).toBeGreaterThan(0);
		for (const text of heard) {
			expect(text).not.toContain(state.agentToken);
			expect(JSON.parse(text).type).toBe("hello");
		}
		expect(follower.bridge.status().role).not.toBe("leader");
	});

	test("the leader turns away a follower that can't prove the token, and lets in an older one that sends it", async () => {
		const state = await testState();
		await omp(state);
		const url = `ws://127.0.0.1:${state.config.port + 1}/v1/agent`;
		const talk = (first: object, then?: (challenge: { nonce: string }) => object) =>
			new Promise<{ messages: { type: string }[]; code?: number }>(resolve => {
				const socket = new WebSocket(url);
				const messages: { type: string; nonce: string }[] = [];
				socket.onopen = () => socket.send(JSON.stringify(first));
				socket.onmessage = event => {
					const message = JSON.parse(String(event.data));
					messages.push(message);
					if (message.type === "challenge" && then) socket.send(JSON.stringify(then(message)));
					if (message.type === "welcome") socket.close();
				};
				socket.onclose = event => resolve({ messages, code: event.code });
			});

		const forged = await talk({ type: "hello", nonce: "f".repeat(43) }, () => ({ type: "auth", proof: "guess" }));
		expect(forged.messages.map(message => message.type)).toEqual(["challenge"]);
		expect(forged.code).toBe(1008);

		const wrongToken = await talk({ type: "hello", token: "not-the-token" });
		expect(wrongToken.messages).toEqual([]);
		expect(wrongToken.code).toBe(1008);

		const legacy = await talk({ type: "hello", token: state.agentToken });
		expect(legacy.messages.map(message => message.type)).toEqual(["welcome"]);
	});

	test("a leader that leaves during the welcome wait triggers a fresh election", async () => {
		const state = await testState();
		// A leader that accepts the hello, then exits before welcoming.
		const leaving = Bun.serve({
			hostname: "127.0.0.1",
			port: state.config.port + 1,
			fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("", { status: 426 })),
			websocket: {
				message: ws => {
					setTimeout(() => {
						ws.close();
						leaving.stop(true);
					}, 50);
				},
			},
		});
		cleanup.push(() => leaving.stop(true));
		const process = await omp(state);
		await waitFor(() => process.bridge.status().role === "leader");
	});

	test("a follower takes over when the leader exits, and republishes its open requests", async () => {
		const state = await testState();
		const leader = await omp(state);
		const follower = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const device = await pairedDevice(state, base);
		const request = follower.ask("s2");

		leader.bridge.stop();
		await waitFor(() => follower.bridge.status().role === "leader");
		const list = await device.call(base, "GET", "/v1/requests");
		expect(list.body.requests.map((open: { requestId: string }) => open.requestId)).toEqual([request.requestId]);
		expect((await device.answer(base, request.requestId, 1, { db: "postgres" })).status).toBe("accepted");
	});

	test("a retry after leader failover still gets the follower's receipt", async () => {
		const state = await testState();
		const leader = await omp(state);
		const follower = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const device = await pairedDevice(state, base);
		const request = follower.ask("s3");
		await waitFor(() => leader.bridge.status().role === "leader" && follower.bridge.status().role === "follower");
		const receipt = await device.answer(base, request.requestId, 1, { db: "sqlite" }, "failover-key");
		expect(receipt.status).toBe("accepted");

		leader.bridge.stop();
		await waitFor(() => follower.bridge.status().role === "leader");
		expect(await device.answer(base, request.requestId, 1, { db: "sqlite" }, "failover-key")).toEqual(receipt);
		const other = await device.answer(base, request.requestId, 1, { db: "sqlite" });
		expect(other.status === "rejected" && other.reason).toBe("already_answered");
	});

	test("a follower's requests close for devices when it exits", async () => {
		const state = await testState();
		const leader = await omp(state);
		const follower = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const device = await pairedDevice(state, base);
		const request = follower.ask("s2");
		const stream = await device.stream(base);
		cleanup.push(() => stream.close());
		await stream.next("snapshot");
		follower.bridge.stop();
		const closed = await stream.next("closed");
		expect(closed).toMatchObject({ request: { requestId: request.requestId, state: "session_ended" } });
	});

	test("a revoked device is cut off", async () => {
		const state = await testState();
		const leader = await omp(state);
		const base = leader.bridge.urls()[0]!;
		const device = await pairedDevice(state, base);
		const stream = await device.stream(base);
		cleanup.push(() => stream.close());
		await stream.next("snapshot");

		expect(state.revoke(device.deviceId)).toHaveLength(1);
		leader.ask("s1");
		await stream.next("revoked");
		await waitFor(() => stream.ended);
		expect((await device.call(base, "GET", "/v1/requests")).status).toBe(401);
	});
});

describe("/pager listen", () => {
	test("the serving window follows a new setting from any window, without a restart", async () => {
		// 192.0.2.1 is reserved for documentation, so no computer has it: a setting that can't be served.
		const state = await testState({ listen: "192.0.2.1" });
		const leader = await omp(state);
		const follower = await omp(state);
		expect(leader.bridge.urls()).toEqual([]);
		expect(leader.bridge.status()).toMatchObject({ role: "leader", error: expect.stringContaining("/pager listen") });

		// Changed in the follower's window: the leader rebinds and tells it where devices reach it now.
		await follower.bridge.listen("loopback");
		const base = `https://127.0.0.1:${state.config.port}`;
		expect(follower.bridge.urls()).toEqual([base]);
		expect(leader.bridge.urls()).toEqual([base]);
		expect(leader.bridge.status()).toEqual({ role: "leader", urls: [base], note: undefined, error: undefined });
		const device = await pairedDevice(state, base);
		const stream = await device.stream(base);
		cleanup.push(() => stream.close());

		// Changed in the leader's own window: it applies at once, and back again on the same port.
		await leader.bridge.listen("192.0.2.1");
		expect(leader.bridge.urls()).toEqual([]);
		await waitFor(() => (follower.bridge.urls().length === 0 ? true : undefined));
		await leader.bridge.listen("loopback");
		expect(leader.bridge.urls()).toEqual([base]);
		await pairedDevice(state, base);
		await waitFor(() => (follower.bridge.urls().length === 1 ? true : undefined));

		// A window that takes over later serves the setting on disk, not the one it started with.
		leader.bridge.stop();
		await waitFor(() => (follower.bridge.status().role === "leader" ? true : undefined));
		expect(follower.bridge.urls()).toEqual([base]);
	});

	test("a device port that was busy is tried again until it opens", async () => {
		const state = await testState();
		const squatter = net.createServer();
		await new Promise<void>(resolve => squatter.listen(state.config.port, "127.0.0.1", resolve));
		const leader = await omp(state);
		expect(leader.bridge.urls()).toEqual([]);
		expect(leader.bridge.status()).toMatchObject({ error: expect.stringContaining("already taken") });
		await new Promise(resolve => squatter.close(resolve));
		await waitFor(() => (leader.bridge.urls().length === 1 ? true : undefined));
		expect(leader.bridge.status()).toMatchObject({ error: undefined });
		await pairedDevice(state, leader.bridge.urls()[0]!);
	});
});

describe("reach", () => {
	test("says whether paired devices can get here, and never guesses while starting", async () => {
		const reachable = await testState();
		const bridge = await Bridge.create(reachable, new RequestBook({ hostId: reachable.config.hostId, hostName: "Test Mac" }));
		// 192.0.2.1 is reserved for documentation, so no computer has it, Tailscale or not.
		const lonely = await testState({ listen: "192.0.2.1" });
		const stranded = await Bridge.create(lonely, new RequestBook({ hostId: lonely.config.hostId, hostName: "Test Mac" }));
		try {
			expect(bridge.reach()).toBe("unknown");
			await bridge.start();
			expect(bridge.reach()).toBe("reachable");
			await stranded.start();
			expect(stranded.reach()).toBe("unreachable");
		} finally {
			bridge.stop();
			stranded.stop();
		}
	});
});
