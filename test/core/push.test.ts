import { afterEach, describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import * as fs from "node:fs";
import * as http2 from "node:http2";
import * as path from "node:path";
import { PagerCommands } from "../../core/commands";
import { parseAsk } from "../../omp/form";
import { Bridge } from "../../core/hub";
import type { PendingRequest } from "../../core/protocol";
import {
	ApnsClient,
	type ApnsMessage,
	checkApnsKey,
	PushNotifier,
	type PushResult,
	type PushSender,
	providerToken,
	questionAlert,
	questionMessage,
	badgeMessage,
	RelayClient,
	relayRequest,
	testMessage,
} from "../../core/push";
import { RequestBook } from "../../core/requests";
import type { ApnsCredentials, HostState, PushRegistration } from "../../core/state";
import { FORM, TestDevice, testState, waitFor } from "../helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function apnsKey(): string {
	return generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
}

const CREDENTIALS: ApnsCredentials = { teamId: "TEAM123456", keyId: "KEY1234567", privateKey: apnsKey() };
const TOKEN = "a".repeat(64);
const TARGET: PushRegistration = { token: TOKEN, environment: "development", topic: "com.thecookielab.piedpager", updatedAt: "" };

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

function request(overrides: Partial<PendingRequest> = {}, form = FORM): PendingRequest {
	const parsed = parseAsk(form)!;
	return {
		requestId: "0190f2c4-0000-7000-8000-000000000001",
		revision: 1,
		fingerprint: "f",
		toolCallId: "t",
		origin: { hostId: "host", hostName: "Studio Mac", sessionId: "s1", project: "pied-pager", subagent: false },
		form: parsed.schema,
		defaults: parsed.defaults,
		createdAt: new Date().toISOString(),
		expiresAt: null,
		state: "open",
		...overrides,
	};
}

/** Records what would go to APNs, answering with `results` in turn (then success). */
function fakeSender(results: PushResult[] = []) {
	const sent: { target: PushRegistration; message: ApnsMessage }[] = [];
	const sender: PushSender = {
		send: async (target, message) => {
			sent.push({ target, message });
			return results.shift() ?? { ok: true };
		},
		close: () => {},
	};
	return { sent, factory: () => sender };
}

async function stateWithDevice(push = true): Promise<HostState> {
	const state = await testState();
	state.addDevice({ deviceId: "phone-0001", name: "David's iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
	if (push) state.setPush("phone-0001", TARGET);
	state.saveApns(CREDENTIALS);
	return state;
}

describe("APNs client", () => {
	test("the provider token is an ES256 JWT APNs can check with the key", () => {
		const token = providerToken(CREDENTIALS, Date.UTC(2026, 11, 9));
		const [header, claims, signature] = token.split(".");
		expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY1234567" });
		expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iss: "TEAM123456", iat: Date.UTC(2026, 11, 9) / 1000 });
		const key = createPublicKey(CREDENTIALS.privateKey);
		expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
	});

	test("only P-256 .p8 keys pass the setup check", () => {
		expect(checkApnsKey(CREDENTIALS.privateKey)).toBeUndefined();
		expect(checkApnsKey("not a key")).toContain(".p8");
		const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
		expect(checkApnsKey(rsa)).toContain("isn't an APNs key");
	});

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

describe("banner copy", () => {
	test("names the project and computer, and previews the question", () => {
		const alert = questionAlert(request(), true, 0);
		expect(alert.title).toBe("📟 Beep beep! pied-pager needs you");
		expect(alert.subtitle).toBe("On Studio Mac");
		expect(alert.body).toBe("Which database? (+1 more)");
		// Like the app's list, a form's intro wins over its first field, and a lone field stands alone.
		expect(questionAlert(request({}, `<form><h2>Ship it?</h2>${FORM.slice(6)}`), true).body).toBe("Ship it?");
		expect(questionAlert(request({}, `<form><label>Name? <input type="text" name="n"></label></form>`), true).body).toBe("Name?");
		// Every title is branded and names the project.
		for (let pick = 0; pick < 5; pick++) expect(questionAlert(request(), true, pick).title).toContain("pied-pager");
	});

	test("keeps the question private when previews are off, and says when a helper agent asks", () => {
		const alert = questionAlert(request({ origin: { hostId: "h", hostName: "Studio Mac", sessionId: "s", project: "", subagent: true } }), false, 3);
		expect(alert.title).toBe("🙋 Your agent has a question");
		expect(alert.subtitle).toBe("A helper agent on Studio Mac");
		expect(alert.body).not.toContain("database");
	});

	test("clips long questions to fit a banner", () => {
		const long = `<form><label>${"Should we really ".repeat(30)}? <input type="text" name="x"></label></form>`;
		const body = questionAlert(request({}, long), true).body;
		expect(body.length).toBeLessThanOrEqual(178);
		expect(body).toEndWith("…");
	});
});

describe("push notifier", () => {
	test("pages every listening device once per new question, with the open count as badge", async () => {
		const state = await stateWithDevice();
		state.addDevice({ deviceId: "watch-0001", name: "Watch", publicKey: "k", pairedAt: "" });
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory);
		cleanup.push(() => notifier.stop());

		notifier.opened(request(), 3, true);
		notifier.opened(request(), 3, false);
		notifier.opened(request(), 3, true);
		await waitFor(() => fake.sent.length === 1);
		const { target, message } = fake.sent[0]!;
		expect(target.token).toBe(TOKEN);
		expect(message.urgent).toBe(true);
		expect(message.collapseId).toBe(request().requestId);
		expect(message.payload.aps).toMatchObject({ badge: 3, sound: "default", "thread-id": "s1", category: "PP_QUESTION" });
		expect(message.payload.pp).toEqual({ requestId: request().requestId, hostId: "host" });
	});

	test("a new leader doesn't page again for questions asked before it took over", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory);
		notifier.opened(request({ createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }), 1, true);
		await Bun.sleep(20);
		expect(fake.sent).toHaveLength(0);
	});

	test("closing questions settles the badge quietly, once per burst", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory);
		cleanup.push(() => notifier.stop());
		notifier.closed(2);
		notifier.closed(1);
		notifier.closed(0);
		await waitFor(() => fake.sent.length === 1, 2000);
		await Bun.sleep(50);
		expect(fake.sent).toHaveLength(1);
		expect(fake.sent[0]!.message).toEqual({ payload: { aps: { badge: 0 } }, urgent: false });
	});

	test("drops a dead token, and remembers why a push failed", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender([{ ok: false, status: 410, reason: "Unregistered" }]);
		const notifier = new PushNotifier(state, fake.factory);
		const reports = await notifier.test(0);
		expect(reports).toEqual([{ device: "David's iPhone", result: { ok: false, status: 410, reason: "Unregistered" } }]);
		expect(state.device("phone-0001")!.push).toBeUndefined();
		expect(notifier.lastError).toContain("stale");

		const keyProblem = new PushNotifier(state, fakeSender([{ ok: false, status: 403, reason: "InvalidProviderToken" }]).factory);
		state.setPush("phone-0001", TARGET);
		await keyProblem.test(0);
		expect(keyProblem.lastError).toContain("Team ID");
		// Only dead tokens are dropped.
		expect(state.device("phone-0001")!.push?.token).toBe(TOKEN);
	});

	test("does nothing without a key or a listening device", async () => {
		const quiet = await stateWithDevice(false);
		const fake = fakeSender();
		expect(await new PushNotifier(quiet, fake.factory).test(0)).toEqual([]);
		const keyless = await testState();
		keyless.addDevice({ deviceId: "phone-0001", name: "iPhone", publicKey: "k", pairedAt: "" });
		keyless.setPush("phone-0001", TARGET);
		expect(await new PushNotifier(keyless, fake.factory).test(0)).toEqual([]);
		expect(fake.sent).toHaveLength(0);
	});
});

describe("push through the hub", () => {
	async function leader(state: HostState, factory: () => PushSender) {
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book, factory);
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
		expect(fake.sent[1]!.message).toEqual({ payload: { aps: { badge: 0 } }, urgent: false });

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
		const bridge = await Bridge.create(state, book, factory);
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

const RELAY = `ppr1.${"0".repeat(32)}.${"x".repeat(43)}`;

describe("push relay", () => {
	function fakeRelay(reply: () => Response = () => new Response(JSON.stringify({ ok: true }))) {
		const seen: { url: string; headers: Record<string, string>; body: any }[] = [];
		const fetcher = (async (url: string, init: RequestInit) => {
			seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
			return reply();
		}) as unknown as typeof fetch;
		return { seen, client: new RelayClient("https://relay.test/", fetcher) };
	}

	test("sends only the kind, badge and opaque ids, never the question", () => {
		const question = relayRequest(questionMessage(request(), 2, true));
		expect(question).toEqual({
			kind: "question",
			badge: 2,
			requestId: request().requestId,
			hostId: "host",
			threadId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
		});
		expect(JSON.stringify(question)).not.toMatch(/database|pied-pager|Studio Mac|s1/);
		expect(relayRequest(testMessage("Studio Mac", 1))).toEqual({ kind: "test", badge: 1 });
		expect(relayRequest(badgeMessage(0))).toEqual({ kind: "badge", badge: 0 });
	});

	test("posts to the relay with the device's credential and reads its answers", async () => {
		const ok = fakeRelay();
		expect(await ok.client.send({ ...TARGET, relay: RELAY }, badgeMessage(3))).toEqual({ ok: true });
		expect(ok.seen[0]).toMatchObject({ url: "https://relay.test/v1/pushes", headers: { authorization: `Bearer ${RELAY}` }, body: { kind: "badge", badge: 3 } });

		const unpaid = fakeRelay(() => new Response(JSON.stringify({ error: "subscription_required" }), { status: 402 }));
		expect(await unpaid.client.send({ ...TARGET, relay: RELAY }, badgeMessage(0))).toEqual({ ok: false, status: 402, reason: "subscription_required" });

		const apple = fakeRelay(() => new Response(JSON.stringify({ error: "apns", reason: "TopicDisallowed" }), { status: 502 }));
		expect(await apple.client.send({ ...TARGET, relay: RELAY }, badgeMessage(0))).toMatchObject({ reason: "TopicDisallowed" });

		const down = new RelayClient("http://127.0.0.1:1");
		expect((await down.send({ ...TARGET, relay: RELAY }, badgeMessage(0))).ok).toBe(false);
	});

	test("without a key of its own, the computer pages relay-registered devices through the relay", async () => {
		const state = await testState();
		state.addDevice({ deviceId: "phone-0001", name: "iPhone", publicKey: "k", pairedAt: "" });
		state.addDevice({ deviceId: "phone-0002", name: "Old iPhone", publicKey: "k", pairedAt: "" });
		state.setPush("phone-0001", { ...TARGET, relay: RELAY });
		state.setPush("phone-0002", { ...TARGET, token: "b".repeat(64) });
		const fake = fakeSender();
		const asked: unknown[] = [];
		const notifier = new PushNotifier(state, credentials => {
			asked.push(credentials);
			return fake.factory();
		});
		const reports = await notifier.test(0);
		expect(asked).toEqual([undefined]);
		expect(reports.map(report => report.device)).toEqual(["iPhone"]);
		expect(fake.sent[0]!.target.relay).toBe(RELAY);
	});

	test("a credential the relay forgot is dropped, the token kept; a 402 explains the subscription", async () => {
		const state = await testState();
		state.addDevice({ deviceId: "phone-0001", name: "iPhone", publicKey: "k", pairedAt: "" });
		state.setPush("phone-0001", { ...TARGET, relay: RELAY });
		const unpaid = new PushNotifier(state, fakeSender([{ ok: false, status: 402, reason: "subscription_required" }]).factory);
		await unpaid.test(0);
		expect(unpaid.lastError).toContain("Pied Pager Plus");
		expect(state.device("phone-0001")!.push?.relay).toBe(RELAY);

		const forgot = new PushNotifier(state, fakeSender([{ ok: false, status: 401, reason: "unknown_credential" }]).factory);
		await forgot.test(0);
		expect(state.device("phone-0001")!.push).toMatchObject({ token: TOKEN });
		expect(state.device("phone-0001")!.push?.relay).toBeUndefined();
		expect(forgot.lastError).toContain("signs up again");

		// A credential the app replaced while that push was in flight stays.
		const fresh = `ppr1.${"1".repeat(32)}.${"y".repeat(43)}`;
		state.setPush("phone-0001", { ...TARGET, relay: RELAY });
		const racing = new PushNotifier(state, () => ({
			send: async () => {
				state.setPush("phone-0001", { ...TARGET, relay: fresh });
				return { ok: false, status: 401, reason: "unknown_credential" };
			},
			close: () => {},
		}));
		await racing.test(0);
		expect(state.device("phone-0001")!.push?.relay).toBe(fresh);
	});

	test("the hub stores a relay credential, and says banners will go through the relay", async () => {
		const state = await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book, fakeSender().factory);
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
});
