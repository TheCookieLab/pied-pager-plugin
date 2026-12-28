import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as http2 from "node:http2";
import * as path from "node:path";
import { PagerCommands } from "../../core/commands";
import { Bridge } from "../../core/hub";
import { parseAsk } from "../../omp/form";
import { ApnsClient, type ApnsMessage, type PushSender } from "../../core/push";
import { RequestBook } from "../../core/requests";
import type { HostState } from "../../core/state";
import { FAST_TIMING, FORM, TestDevice, testState, waitFor } from "../helpers";
import { CREDENTIALS, fakeSender, PREVIEW_KEY_B64, RELAY, stateWithDevice, TARGET, TOKEN } from "../push-fixtures";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

interface Seen {
	path: string;
	headers: http2.IncomingHttpHeaders;
	body: any;
}

/** A stand-in for APNs over cleartext HTTP/2. `reply` decides each answer. */
function mockApns(reply: (seen: Seen, index: number) => { status: number; reason?: string } = () => ({ status: 200 })) {
	const seen: Seen[] = [];
	const server = http2.createServer();
	server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
		let body = "";
		stream.setEncoding("utf8");
		stream.on("data", chunk => (body += chunk));
		stream.on("end", () => {
			const entry = { path: String(headers[":path"]), headers, body: JSON.parse(body) };
			seen.push(entry);
			const { status, reason } = reply(entry, seen.length - 1);
			stream.respond({ ":status": status, "apns-id": "id" });
			stream.end(reason ? JSON.stringify({ reason }) : "");
		});
	});
	const ready = new Promise<string>(resolve => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
	cleanup.push(() => server.close());
	return { seen, ready };
}

describe("APNs client", () => {
	test("posts the payload with APNs headers, reusing one connection and token", async () => {
		const apns = mockApns();
		const origin = await apns.ready;
		const client = new ApnsClient(CREDENTIALS, { development: origin, production: "http://127.0.0.1:1" });
		cleanup.push(() => client.close());
		const message: ApnsMessage = { payload: { aps: { badge: 2, alert: { title: "t", body: "b" } } }, collapseId: "req-1", urgent: true };
		expect(await client.send(TARGET, message)).toEqual({ ok: true });
		expect(await client.send(TARGET, { payload: { aps: { badge: 1 } }, urgent: false })).toEqual({ ok: true });

		const [first, second] = apns.seen;
		expect(first!.path).toBe(`/3/device/${TOKEN}`);
		expect(first!.headers).toMatchObject({
			"apns-topic": "com.thecookielab.piedpager",
			"apns-push-type": "alert",
			"apns-priority": "10",
			"apns-collapse-id": "req-1",
		});
		expect(first!.body).toEqual(message.payload);
		expect(second!.headers["apns-priority"]).toBe("5");
		expect(second!.headers["apns-collapse-id"]).toBeUndefined();
		expect(second!.headers.authorization).toBe(first!.headers.authorization!);
		expect(String(first!.headers.authorization)).toStartWith("bearer ");
	});

	test("reports APNs refusals, and renews an expired provider token once", async () => {
		const apns = mockApns((_seen, index) => (index === 0 ? { status: 403, reason: "ExpiredProviderToken" } : { status: 410, reason: "Unregistered" }));
		const origin = await apns.ready;
		let now = 1_000_000;
		const client = new ApnsClient(CREDENTIALS, { development: origin, production: origin }, () => (now += 1000));
		cleanup.push(() => client.close());
		expect(await client.send(TARGET, { payload: { aps: { badge: 0 } }, urgent: false })).toEqual({ ok: false, status: 410, reason: "Unregistered" });
		expect(apns.seen).toHaveLength(2);
		expect(apns.seen[1]!.headers.authorization).not.toBe(apns.seen[0]!.headers.authorization!);
	});

	test("an unreachable APNs is a result, not a crash", async () => {
		const client = new ApnsClient(CREDENTIALS, { development: "http://127.0.0.1:1", production: "http://127.0.0.1:1" });
		cleanup.push(() => client.close());
		const result = await client.send(TARGET, { payload: { aps: { badge: 0 } }, urgent: false });
		expect(result.ok).toBe(false);
	});
});

describe("push through the hub", () => {
	async function leader(state: HostState, factory: () => PushSender) {
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book, { pushSender: factory, timing: FAST_TIMING });
		cleanup.push(() => bridge.stop());
		await bridge.start();
		return { book, bridge, base: bridge.urls()[0]! };
	}

	test("a paired device registers its token, and new questions page it", async () => {
		const state = await testState();
		const fake = fakeSender();
		const { book, base } = await leader(state, fake.factory);
		const device = await TestDevice.create();
		const { code } = state.createPairingCode();
		expect((await device.pair(base, state.config.hostId, code)).status).toBe(200);

		const body = (token: string, extra = {}) => JSON.stringify({ token, environment: "development", topic: "com.thecookielab.piedpager", ...extra });
		expect((await device.call(base, "POST", "/v1/push-token", body("zz"))).status).toBe(400);
		expect((await device.call(base, "POST", "/v1/push-token", body(TOKEN, { environment: "staging" }))).status).toBe(400);
		const registered = await device.call(base, "POST", "/v1/push-token", body(TOKEN.toUpperCase()));
		expect(registered).toMatchObject({ status: 200, signed: true, body: { registered: true, hostReady: false } });
		expect(state.device(device.deviceId)!.push).toMatchObject({ token: TOKEN, environment: "development" });
		// Strangers can't register.
		expect((await (await TestDevice.create()).call(base, "POST", "/v1/push-token", body(TOKEN))).status).toBe(401);

		state.saveApns(CREDENTIALS);
		const answers: unknown[] = [];
		const asked = book.publish(
			{ question: parseAsk(FORM)!, toolCallId: "t", sessionId: "s1", project: "proj", subagent: false, expiresAt: null },
			answer => answers.push(answer.data),
		);
		await waitFor(() => fake.sent.length === 1);
		expect(fake.sent[0]!.message.payload).toMatchObject({ aps: { badge: 1 }, pp: { requestId: asked.requestId } });

		expect((await device.answer(base, asked.requestId, 1, { db: "sqlite" })).status).toBe("accepted");
		await waitFor(() => fake.sent.length === 2, 2000);
		expect(fake.sent[1]!.message).toEqual({ payload: { aps: { badge: 0 } }, urgent: false, hostId: state.config.hostId });

		// An empty token turns pushes off for this device.
		expect((await device.call(base, "POST", "/v1/push-token", body(""))).body).toEqual({ registered: false, hostReady: true, via: "key" });
		expect(state.device(device.deviceId)!.push).toBeUndefined();
	});
});

describe("/pager push", () => {
	function fakeUi() {
		const notes: { text: string; level: string }[] = [];
		return { ctx: { ui: { notify: (text: string, level = "info") => notes.push({ text, level }) } } as never, notes };
	}

	async function commands(factory?: () => PushSender) {
		const state = await stateWithDevice();
		fs.rmSync(path.join(state.home, "apns.json"));
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book, { pushSender: factory, timing: FAST_TIMING });
		const pager = new PagerCommands(state, book, bridge);
		cleanup.push(() => {
			pager.dispose();
			bridge.stop();
		});
		return { state, pager };
	}

	test("explains setup, stores a key, then sends a test banner", async () => {
		const fake = fakeSender();
		const { state, pager } = await commands(fake.factory);
		const ui = fakeUi();

		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("not set up yet");
		expect(ui.notes.at(-1)!.text).toContain("Apple Push Notifications service");
		await pager.run("push test", ui.ctx);
		expect(ui.notes.at(-1)!.level).toBe("warning");

		const keyFile = path.join(state.home, "AuthKey_ABCDE12345.p8");
		fs.writeFileSync(keyFile, CREDENTIALS.privateKey);
		await pager.run(`push setup ${keyFile}`, ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("Usage");
		await pager.run(`push setup ${keyFile} team123456`, ui.ctx);
		expect(state.apns()).toEqual({ teamId: "TEAM123456", keyId: "ABCDE12345", privateKey: CREDENTIALS.privateKey });
		expect(fs.statSync(path.join(state.home, "apns.json")).mode & 0o777).toBe(0o600);
		expect(ui.notes.at(-1)!.text).toContain("🔑");

		const renamed = path.join(state.home, "my key.p8");
		fs.writeFileSync(renamed, CREDENTIALS.privateKey);
		await pager.run(`push setup ${renamed} TEAM123456 KEY1234567`, ui.ctx);
		expect(state.apns()?.keyId).toBe("KEY1234567");

		await pager.run("push test", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("on its way");
		expect(fake.sent[0]!.message.payload.aps.alert?.title).toContain("Testing");

		await pager.run("status", ui.ctx);
		expect(ui.notes.at(-1)!.text).toMatch(/Push banners +on \(key KEY1234567\) · 1 device listening/);
	});

	test("with the App Store app, banners go through the relay with nothing to set up", async () => {
		const fake = fakeSender();
		const { state, pager } = await commands(fake.factory);
		const ui = fakeUi();
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("nothing to set up here");

		state.setPush("phone-0001", { ...TARGET, environment: "production", relay: RELAY });
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("through Pied Pager's relay · 1 device listening");
		expect(ui.notes.at(-1)!.text).toContain("App Store build, via the relay");
		await pager.run("push test", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("on its way");
		expect(fake.sent[0]!.target.relay).toBe(RELAY);
	});

	test("says what banners say: sealed words for devices with a preview key, and how to get them otherwise", async () => {
		const { state, pager } = await commands(fakeSender().factory);
		const ui = fakeUi();
		state.setPush("phone-0001", { ...TARGET, environment: "production", relay: RELAY });
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("What banners say: only that something needs you. To read the question right on the banner, turn on Show the question in banners");
		state.setPush("phone-0001", { ...TARGET, environment: "production", relay: RELAY, previewKey: PREVIEW_KEY_B64 });
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("the question's first line, sealed so the relay can't read a word · 1 device");
		expect(ui.notes.at(-1)!.text).not.toContain(PREVIEW_KEY_B64);
		state.saveApns(CREDENTIALS);
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("What banners say: the project, this computer and the question's first line\n");
	});

	test("says which devices hear about finished runs, and when none can", async () => {
		const { state, pager } = await commands(fakeSender().factory);
		const ui = fakeUi();
		state.setPush("phone-0001", { ...TARGET, environment: "production", relay: RELAY });
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("Finished runs: no device wants banners for these");
		state.setPush("phone-0001", { ...TARGET, environment: "production", relay: RELAY, finished: true });
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("Finished runs: a banner for runs of 30 seconds or more · 1 device listening");
		const file = path.join(state.home, "config.json");
		fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), finishBannerSeconds: 0 }));
		await pager.run("push", ui.ctx);
		expect(ui.notes.at(-1)!.text).toContain("Finished runs: no banners from this computer");
	});

	test("refuses files that aren't APNs keys", async () => {
		const { state, pager } = await commands();
		const ui = fakeUi();
		const bogus = path.join(state.home, "AuthKey_ABCDE12345.p8");
		fs.writeFileSync(bogus, "hello");
		await pager.run(`push setup ${bogus} TEAM123456`, ui.ctx);
		expect(ui.notes.at(-1)!.level).toBe("error");
		expect(state.apns()).toBeUndefined();
	});
});

describe("push relay through the hub", () => {
	test("the hub stores a relay credential, and says banners will go through the relay", async () => {
		const state = await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book, { pushSender: fakeSender().factory, timing: FAST_TIMING });
		cleanup.push(() => bridge.stop());
		await bridge.start();
		const base = bridge.urls()[0]!;
		const device = await TestDevice.create();
		const { code } = state.createPairingCode();
		expect((await device.pair(base, state.config.hostId, code)).status).toBe(200);
		const body = (extra = {}) => JSON.stringify({ token: TOKEN, environment: "production", topic: "com.thecookielab.piedpager", ...extra });
		expect((await device.call(base, "POST", "/v1/push-token", body({ relay: "nope" }))).status).toBe(400);
		expect((await device.call(base, "POST", "/v1/push-token", body())).body).toEqual({ registered: true, hostReady: false, via: null });
		expect((await device.call(base, "POST", "/v1/push-token", body({ relay: RELAY }))).body).toEqual({ registered: true, hostReady: true, via: "relay" });
		expect(state.device(device.deviceId)!.push?.relay).toBe(RELAY);
	});

	test("the hub says it takes preview keys, keeps a device's key with its registration, and forgets it when the device stops sending one", async () => {
		const state = await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book, { pushSender: fakeSender().factory, timing: FAST_TIMING });
		cleanup.push(() => bridge.stop());
		await bridge.start();
		const base = bridge.urls()[0]!;
		const device = await TestDevice.create();
		const { code } = state.createPairingCode();
		expect((await device.pair(base, state.config.hostId, code)).status).toBe(200);
		expect((await device.call(base, "GET", "/v1/host")).body.capabilities).toContain("previews");
		const body = (extra = {}) => JSON.stringify({ token: TOKEN, environment: "production", topic: "com.thecookielab.piedpager", relay: RELAY, ...extra });
		for (const previewKey of ["", "short", 7, Buffer.alloc(31).toString("base64"), Buffer.alloc(32).toString("base64url")]) {
			expect((await device.call(base, "POST", "/v1/push-token", body({ previewKey }))).status).toBe(400);
		}
		expect((await device.call(base, "POST", "/v1/push-token", body({ previewKey: PREVIEW_KEY_B64 }))).body).toEqual({ registered: true, hostReady: true, via: "relay" });
		expect(state.device(device.deviceId)!.push?.previewKey).toBe(PREVIEW_KEY_B64);
		// An app from before previews, or one with the switch off, sends none.
		expect((await device.call(base, "POST", "/v1/push-token", body())).status).toBe(200);
		expect(state.device(device.deviceId)!.push).not.toHaveProperty("previewKey");
		expect(state.device(device.deviceId)!.push?.relay).toBe(RELAY);
	});
});
