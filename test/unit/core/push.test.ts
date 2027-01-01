import { afterEach, describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { permissionPrompt } from "../../../core/permission";
import { practiceQuestion } from "../../../core/practice";
import { approvalAlert, badgeMessage, checkApnsKey, finishedMessage, providerToken, PushNotifier, questionAlert, questionMessage, RelayClient, relayRequest, sudoAlert, testMessage } from "../../../core/push";
import { FORM, testState, waitFor } from "../../helpers";
import { openPreview, PREVIEW_SEALED_LENGTH } from "../../../core/preview";
import { CREDENTIALS, fakeSender, PREVIEW_KEY_B64, RELAY, request, stateWithDevice, TARGET, TOKEN } from "../../push-fixtures";

const FAST = 10;
/** That many requests open, none of them an approval prompt. */
const open = (count: number) => ({ questions: count, approvals: 0, sudo: 0 });
const FINISH = { sessionId: "0190f2c4-0000-7000-8000-0000000000aa", project: "pied-pager", said: "Fixed the login bug." };
const HOST = { hostId: "host", hostName: "Studio Mac" };
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("APNs provider token and key check", () => {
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

	test("a practice question says so, since its words are Pied Pager's own", () => {
		const practice = practiceQuestion();
		const asked = request({ practice: true, form: practice.schema, defaults: practice.defaults, origin: { hostId: "h", hostName: "Studio Mac", sessionId: "practice-1", project: "Practice", subagent: false } });
		// The same with previews off: there is nothing of the user's in it to hold back.
		for (const preview of [true, false]) {
			expect(questionAlert(asked, preview)).toEqual({
				title: "🍵 A practice question for you",
				subtitle: "From /pager try on Studio Mac",
				body: "Tea or coffee? Tap to answer. Your agent never sees this one.",
			});
		}
		// Through the relay it is a question like any other: a kind, a badge and opaque ids.
		const relayed = relayRequest({ ...questionMessage(asked, 1, true), hostId: "h" });
		expect(Object.keys(relayed).sort()).toEqual(Object.keys(relayRequest({ ...questionMessage(request(), 1, true), hostId: "h" })).sort());
		expect(JSON.stringify(relayed)).not.toMatch(/practice|tea|coffee/i);
	});

	test("keeps the question private when previews are off, and says when a helper agent asks", () => {
		const alert = questionAlert(request({ origin: { hostId: "h", hostName: "Studio Mac", sessionId: "s", project: "", subagent: true } }), false, 3);
		expect(alert.title).toBe("🙋 Your agent has a question");
		expect(alert.subtitle).toBe("A helper agent on Studio Mac");
		expect(alert.body).not.toContain("database");
	});

	test("a finish names the project and says what the agent said only with previews on, never that it worked", () => {
		const { payload, collapseId, urgent } = finishedMessage(FINISH, HOST, 2, true);
		expect(payload.aps.alert).toEqual({ title: "pied-pager has an update", subtitle: "On Studio Mac", body: "Fixed the login bug." });
		expect(payload.aps).toMatchObject({ badge: 2, sound: "default", "thread-id": FINISH.sessionId });
		expect(payload.pp).toEqual({ sessionId: FINISH.sessionId, hostId: "host" });
		expect(collapseId!.length).toBeLessThanOrEqual(64);
		expect(urgent).toBe(true);
		expect(finishedMessage(FINISH, HOST, 0, false).payload.aps.alert?.body).toBe("Tap to see where it stands.");
		expect(finishedMessage({ ...FINISH, said: "" }, HOST, 0, true).payload.aps.alert?.body).toBe("Tap to see where it stands.");
	});

	test("clips long questions to fit a banner", () => {
		const long = `<form><label>${"Should we really ".repeat(30)}? <input type="text" name="x"></label></form>`;
		const body = questionAlert(request({}, long), true).body;
		expect(body.length).toBeLessThanOrEqual(178);
		expect(body).toEndWith("…");
	});
});

/** A request for one of the agent's own approval prompts. */
function approval(overrides: Parameters<typeof request>[0] = {}) {
	const permission = permissionPrompt({
		tool: "bash",
		text: "Allow tool: bash\nCommand: rm -rf build",
		choices: [
			{ id: "once", label: "Approve", role: "approve", lasting: false },
			{ id: "deny", label: "Deny", role: "deny", lasting: false },
		],
	});
	return request({ requestId: "0190f2c4-0000-7000-8000-00000000000a", kind: "permission", permission, form: { context: [], fields: [], cards: [] }, defaults: {}, ...overrides });
}

describe("approval banners", () => {
	test("name the project and the tool, and leave what the tool would do to the app", () => {
		const alert = approvalAlert(approval(), true);
		expect(alert).toEqual({ title: "✋ pied-pager is waiting for your OK", subtitle: "On Studio Mac", body: "It wants to use bash. Tap to see exactly what, then make the call." });
		const message = questionMessage(approval(), 2, true);
		expect(message.payload.aps.alert).toEqual(alert);
		expect(JSON.stringify(message)).not.toContain("rm -rf");
		// With previews off the tool stays home too.
		const quiet = approvalAlert(approval({ origin: { hostId: "h", hostName: "Studio Mac", sessionId: "s", project: "", subagent: true } }), false);
		expect(quiet).toEqual({ title: "✋ Your agent is waiting for your OK", subtitle: "A helper agent on Studio Mac", body: "Something needs your call. Tap to answer from right here." });
	});

	test("through the relay an approval is a question like any other: a kind, a badge and opaque ids", () => {
		const relayed = relayRequest({ ...questionMessage(approval(), 2, true), hostId: "host" });
		expect(relayed).toEqual({ kind: "question", badge: 2, requestId: approval().requestId, hostId: "host", sumBadges: true, threadId: expect.any(String) });
		for (const secret of ["bash", "rm -rf", "pied-pager", "Studio Mac", "s1"]) expect(JSON.stringify(relayed)).not.toContain(secret);
	});

	test("page, and count for, only the devices whose app shows approvals", async () => {
		const state = await stateWithDevice();
		state.addDevice({ deviceId: "phone-0002", name: "New iPhone", publicKey: "k", pairedAt: "" });
		state.setPush("phone-0002", { ...TARGET, token: "b".repeat(64), approvals: true });
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory, Date.now, FAST);
		cleanup.push(() => notifier.stop());
		const tokens = () => fake.sent.map(({ target, message }) => [target.token.slice(0, 1), message.payload.aps.badge]).sort();

		notifier.opened(approval(), { questions: 1, approvals: 1, sudo: 0 }, true);
		await waitFor(() => fake.sent.length === 1);
		await Bun.sleep(20);
		expect(tokens()).toEqual([["b", 2]]);

		// A question pages both, each with the count its app can show.
		fake.sent.length = 0;
		notifier.opened(request(), { questions: 2, approvals: 1, sudo: 0 }, true);
		await waitFor(() => fake.sent.length === 2);
		expect(tokens()).toEqual([
			["a", 2],
			["b", 3],
		]);

		fake.sent.length = 0;
		notifier.closed({ questions: 0, approvals: 1, sudo: 0 });
		await waitFor(() => fake.sent.length === 2);
		expect(tokens()).toEqual([
			["a", 0],
			["b", 1],
		]);
	});

	test("a device that gets no page for an approval still gets the badge update it was owed", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender();
		// A long pause after a close, so its badge update is still waiting when the approval opens.
		const notifier = new PushNotifier(state, fake.factory, Date.now, 60_000);
		cleanup.push(() => notifier.stop());
		notifier.closed(open(0));
		notifier.opened(approval(), { questions: 0, approvals: 1, sudo: 0 }, true);
		await waitFor(() => fake.sent.length === 1);
		expect(fake.sent[0]!.message.payload.aps).toEqual({ badge: 0 });

		// With nothing owed, an approval sends that device nothing at all.
		fake.sent.length = 0;
		notifier.opened(approval({ requestId: "0190f2c4-0000-7000-8000-00000000000b" }), { questions: 0, approvals: 2, sudo: 0 }, true);
		await Bun.sleep(20);
		expect(fake.sent).toEqual([]);
	});
});

describe("a sudo's banner", () => {
	const message = Buffer.from("PP1-sudo rm -rf /private/data").toString("base64");
	const sudo = (project = "pied-pager") =>
		({ ...request({ origin: { hostId: "host", hostName: "Studio Mac", sessionId: "s1", project, subagent: false } }), kind: "sudo", sudo: { message, keyId: "k" } }) as ReturnType<typeof request>;

	test("says who needs an OK, and never what would run, not even sealed", () => {
		const asked = sudo();
		const relayed = relayRequest({ ...questionMessage(asked, 1, true), hostId: "host" }, PREVIEW_KEY_B64);
		const opened = openPreview(relayed.preview as string, PREVIEW_KEY_B64, { hostId: "host", kind: "question", id: asked.requestId });
		expect(opened).toEqual(sudoAlert(asked));
		expect(opened!.title).toBe("🔐 pied-pager needs an admin OK");
		for (const secret of ["rm -rf", message]) expect(JSON.stringify([opened, relayed])).not.toContain(secret);
	});

	test("cuts a very long project name down, so its words still fit in a sealed preview", () => {
		const relayed = relayRequest({ ...questionMessage(sudo("p".repeat(4000)), 1, true), hostId: "host" }, PREVIEW_KEY_B64);
		expect(relayed.preview).toHaveLength(PREVIEW_SEALED_LENGTH);
	});
});

describe("push notifier", () => {
	test("pages every listening device once per new question, with the open count as badge", async () => {
		const state = await stateWithDevice();
		state.addDevice({ deviceId: "watch-0001", name: "Watch", publicKey: "k", pairedAt: "" });
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory, Date.now, FAST);
		cleanup.push(() => notifier.stop());

		notifier.opened(request(), open(3), true);
		notifier.opened(request(), open(3), false);
		notifier.opened(request(), open(3), true);
		await waitFor(() => fake.sent.length === 1);
		const { target, message } = fake.sent[0]!;
		expect(target.token).toBe(TOKEN);
		expect(message.urgent).toBe(true);
		expect(message.collapseId).toBe(request().requestId);
		expect(message.payload.aps).toMatchObject({ badge: 3, sound: "default", "thread-id": "s1", category: "PP_QUESTION" });
		expect(message.payload.pp).toEqual({ requestId: request().requestId, hostId: "host" });
	});

	test("a finish pages only devices that asked for finishes", async () => {
		const state = await stateWithDevice();
		state.setPush("phone-0001", { ...TARGET, finished: true });
		state.addDevice({ deviceId: "phone-0002", name: "Old app", publicKey: "k", pairedAt: "" });
		state.setPush("phone-0002", { ...TARGET, token: "b".repeat(64) });
		state.addDevice({ deviceId: "phone-0003", name: "Switched off", publicKey: "k", pairedAt: "" });
		state.setPush("phone-0003", { ...TARGET, token: "c".repeat(64), finished: false });
		const fake = fakeSender();
		new PushNotifier(state, fake.factory, Date.now, FAST).finished(FINISH, open(0));
		await Bun.sleep(20);
		expect(fake.sent.map(({ target }) => target.token)).toEqual([TOKEN]);
	});

	test("a session that just asked something doesn't page again for finishing", async () => {
		const state = await stateWithDevice();
		state.setPush("phone-0001", { ...TARGET, finished: true });
		const fake = fakeSender();
		let now = Date.now();
		const notifier = new PushNotifier(state, fake.factory, () => now, FAST);
		cleanup.push(() => notifier.stop());
		notifier.opened(request(), open(1), true);
		notifier.finished({ ...FINISH, sessionId: "s1" }, open(0));
		notifier.finished(FINISH, open(0));
		now += 5000;
		notifier.finished({ ...FINISH, sessionId: "s1" }, open(0));
		await waitFor(() => fake.sent.length === 3);
		expect(fake.sent.map(({ message }) => message.payload.aps["thread-id"])).toEqual(["s1", FINISH.sessionId, "s1"]);
		expect(fake.sent[0]!.message.payload.pp).toMatchObject({ requestId: request().requestId });
	});

	test("a new leader doesn't page again for questions asked before it took over", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory, Date.now, FAST);
		notifier.opened(request({ createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }), open(1), true);
		await Bun.sleep(20);
		expect(fake.sent).toHaveLength(0);
	});

	test("closing questions settles the badge quietly, once per burst", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory, Date.now, FAST);
		cleanup.push(() => notifier.stop());
		notifier.closed(open(2));
		notifier.closed(open(1));
		notifier.closed(open(0));
		await waitFor(() => fake.sent.length === 1, 2000);
		await Bun.sleep(50);
		expect(fake.sent).toHaveLength(1);
		expect(fake.sent[0]!.message).toEqual({ payload: { aps: { badge: 0 } }, urgent: false, hostId: state.config.hostId });
	});

	test("drops a dead token, and remembers why a push failed", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender([{ ok: false, status: 410, reason: "Unregistered" }]);
		const notifier = new PushNotifier(state, fake.factory, Date.now, FAST);
		const reports = await notifier.test(open(0));
		expect(reports).toEqual([{ device: "David's iPhone", result: { ok: false, status: 410, reason: "Unregistered" } }]);
		expect(state.device("phone-0001")!.push).toBeUndefined();
		expect(notifier.lastError).toContain("stale");

		const keyProblem = new PushNotifier(state, fakeSender([{ ok: false, status: 403, reason: "InvalidProviderToken" }]).factory);
		state.setPush("phone-0001", TARGET);
		await keyProblem.test(open(0));
		expect(keyProblem.lastError).toContain("Team ID");
		// Only dead tokens are dropped.
		expect(state.device("phone-0001")!.push?.token).toBe(TOKEN);
	});

	test("does nothing without a key or a listening device", async () => {
		const quiet = await stateWithDevice(false);
		const fake = fakeSender();
		expect(await new PushNotifier(quiet, fake.factory).test(open(0))).toEqual([]);
		const keyless = await testState();
		keyless.addDevice({ deviceId: "phone-0001", name: "iPhone", publicKey: "k", pairedAt: "" });
		keyless.setPush("phone-0001", TARGET);
		expect(await new PushNotifier(keyless, fake.factory).test(open(0))).toEqual([]);
		expect(fake.sent).toHaveLength(0);
	});
});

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

	test("a finish tells the relay only that one happened, with the session hashed", () => {
		const finish = relayRequest({ ...finishedMessage(FINISH, HOST, 1, true), hostId: "host" });
		const hashed = expect.stringMatching(/^[A-Za-z0-9_-]{22}$/);
		expect(finish).toEqual({ kind: "finished", badge: 1, hostId: "host", sumBadges: true, sessionRef: hashed, threadId: hashed });
		expect(JSON.stringify(finish)).not.toMatch(/pied-pager|Studio Mac|login|0190f2c4/);
		// The app finds the session by hashing the ids it knows the same way: see PushTests.
		expect(relayRequest(finishedMessage({ ...FINISH, sessionId: "s-1" }, HOST, 0, true)).sessionRef).toBe("aoQLr12MP_JBaIrrFFRuZT");
	});

	test("names the sending computer on every push, so the relay can add up badges across computers", () => {
		const from = (message: ReturnType<typeof badgeMessage>) => relayRequest({ ...message, hostId: "laptop" });
		expect(from(badgeMessage(1))).toEqual({ kind: "badge", badge: 1, hostId: "laptop", sumBadges: true });
		expect(from(testMessage("Studio Mac", 2))).toEqual({ kind: "test", badge: 2, hostId: "laptop", sumBadges: true });
		expect(from(questionMessage(request(), 3, true))).toMatchObject({ kind: "question", badge: 3, hostId: "laptop", sumBadges: true });
	});

	test("posts to the relay with the device's credential and reads its answers", async () => {
		const ok = fakeRelay();
		expect(await ok.client.send({ ...TARGET, relay: RELAY }, badgeMessage(3))).toEqual({ ok: true });
		expect(ok.seen[0]).toMatchObject({ url: "https://relay.test/v1/pushes", headers: { authorization: `Bearer ${RELAY}` }, body: { kind: "badge", badge: 3 } });

		const unpaid = fakeRelay(() => new Response(JSON.stringify({ error: "subscription_required" }), { status: 402 }));
		expect(await unpaid.client.send({ ...TARGET, relay: RELAY }, badgeMessage(0))).toEqual({ ok: false, status: 402, reason: "subscription_required" });

		const apple = fakeRelay(() => new Response(JSON.stringify({ error: "apns", reason: "TopicDisallowed" }), { status: 502 }));
		expect(await apple.client.send({ ...TARGET, relay: RELAY }, badgeMessage(0))).toMatchObject({ reason: "TopicDisallowed" });

		const down = new RelayClient("https://relay.test/", (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch);
		expect((await down.send({ ...TARGET, relay: RELAY }, badgeMessage(0))).ok).toBe(false);
	});

	/** Everything someone holding a relay request could read: its plain fields, and the sealed preview's raw bytes. */
	function readable({ preview, ...plain }: Record<string, unknown>): string {
		return `${JSON.stringify(plain)}\n${Buffer.from(String(preview ?? ""), "base64url").toString("latin1")}`;
	}

	test("for a device with a preview key, the question's banner rides along sealed, and the relay still reads none of it", () => {
		const message = { ...questionMessage(request(), 2, true), hostId: "host" };
		const relayed = relayRequest(message, PREVIEW_KEY_B64);
		expect(relayed).toEqual({
			kind: "question",
			badge: 2,
			requestId: request().requestId,
			hostId: "host",
			sumBadges: true,
			threadId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
			preview: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
		});
		expect(relayed.preview).toHaveLength(PREVIEW_SEALED_LENGTH);
		expect(readable(relayed)).not.toMatch(/database|pied-pager|Studio Mac/);
		// The device reads exactly what a computer with its own APNs key would have sent.
		const opened = openPreview(relayed.preview as string, PREVIEW_KEY_B64, { hostId: "host", kind: "question", id: request().requestId });
		expect(opened).toEqual(message.payload.aps.alert!);
		expect(opened!.body).toBe("Which database? (+1 more)");
	});

	test("finish and test banners are sealed the same way, each for its own banner", () => {
		const finish = relayRequest({ ...finishedMessage(FINISH, HOST, 1, true), hostId: "host" }, PREVIEW_KEY_B64);
		expect(readable(finish)).not.toMatch(/pied-pager|Studio Mac|login/);
		expect(openPreview(finish.preview as string, PREVIEW_KEY_B64, { hostId: "host", kind: "finished", id: finish.sessionRef as string })).toEqual({
			title: "pied-pager has an update",
			subtitle: "On Studio Mac",
			body: "Fixed the login bug.",
		});
		expect(openPreview(finish.preview as string, PREVIEW_KEY_B64, { hostId: "host", kind: "question", id: finish.sessionRef as string })).toBeUndefined();

		const tested = relayRequest({ ...testMessage("Studio Mac", 1, true), hostId: "host" }, PREVIEW_KEY_B64);
		expect(readable(tested)).not.toContain("Studio Mac");
		expect(openPreview(tested.preview as string, PREVIEW_KEY_B64, { hostId: "host", kind: "test", id: "" })?.subtitle).toBe("From Studio Mac");
	});

	test("an approval's sealed banner names the tool, never what it is about to do", () => {
		const prompt = approval();
		const relayed = relayRequest({ ...questionMessage(prompt, 1, true), hostId: "host" }, PREVIEW_KEY_B64);
		const opened = openPreview(relayed.preview as string, PREVIEW_KEY_B64, { hostId: "host", kind: "question", id: prompt.requestId })!;
		expect(opened.body).toContain("bash");
		expect(JSON.stringify(opened)).not.toMatch(/rm -rf|Command/);
	});

	test("nothing is sealed without a key, with previews off, or for a badge", () => {
		const question = { ...questionMessage(request(), 2, true), hostId: "host" };
		expect(relayRequest(question)).not.toHaveProperty("preview");
		expect(relayRequest(question, "not a key")).not.toHaveProperty("preview");
		expect(relayRequest({ ...questionMessage(request(), 2, false), hostId: "host" }, PREVIEW_KEY_B64)).not.toHaveProperty("preview");
		expect(relayRequest({ ...finishedMessage(FINISH, HOST, 1, false), hostId: "host" }, PREVIEW_KEY_B64)).not.toHaveProperty("preview");
		expect(relayRequest({ ...testMessage("Studio Mac", 1), hostId: "host" }, PREVIEW_KEY_B64)).not.toHaveProperty("preview");
		expect(relayRequest({ ...badgeMessage(1), hostId: "host", preview: true }, PREVIEW_KEY_B64)).toEqual({ kind: "badge", badge: 1, hostId: "host", sumBadges: true });
	});

	test("the relay client seals with the key of the device it is paging", async () => {
		const relay = fakeRelay();
		const question = { ...questionMessage(request(), 1, true), hostId: "host" };
		await relay.client.send({ ...TARGET, relay: RELAY, previewKey: PREVIEW_KEY_B64 }, question);
		await relay.client.send({ ...TARGET, relay: RELAY }, question);
		expect(openPreview(relay.seen[0]!.body.preview, PREVIEW_KEY_B64, { hostId: "host", kind: "question", id: request().requestId })?.title).toContain("pied-pager");
		expect(relay.seen[1]!.body).not.toHaveProperty("preview");
	});

	test("pushPreview off on the computer seals nothing, the test banner included", async () => {
		for (const pushPreview of [true, false]) {
			const state = await testState();
			state.updateConfig({ pushPreview });
			state.addDevice({ deviceId: "phone-0001", name: "iPhone", publicKey: "k", pairedAt: "" });
			state.setPush("phone-0001", { ...TARGET, relay: RELAY, previewKey: PREVIEW_KEY_B64 });
			const fake = fakeSender();
			const notifier = new PushNotifier(state, fake.factory);
			cleanup.push(() => notifier.stop());
			notifier.opened(request(), open(1), true);
			await notifier.test(open(1));
			await waitFor(() => fake.sent.length === 2);
			for (const { target, message } of fake.sent) expect("preview" in relayRequest(message, target.previewKey)).toBe(pushPreview);
		}
	});

	test("unpairing a device zeroes this computer's share of its relay badge, and nobody else's", async () => {
		const state = await testState();
		state.addDevice({ deviceId: "phone-0001", name: "iPhone", publicKey: "k", pairedAt: "" });
		state.addDevice({ deviceId: "phone-0002", name: "iPad", publicKey: "k", pairedAt: "" });
		state.setPush("phone-0001", { ...TARGET, relay: RELAY });
		state.setPush("phone-0002", { ...TARGET, token: "b".repeat(64), relay: RELAY });
		const fake = fakeSender();
		const notifier = new PushNotifier(state, () => fake.factory());
		const [iPhone] = state.devices();
		await notifier.release([iPhone!]);
		expect(fake.sent).toHaveLength(1);
		expect(fake.sent[0]!.target.token).toBe(TOKEN);
		expect(relayRequest(fake.sent[0]!.message)).toEqual({ kind: "badge", badge: 0, hostId: state.config.hostId, sumBadges: true });
	});

	test("with its own key, unpairing leaves the badge alone, since a zero there would wipe every computer's count", async () => {
		const state = await stateWithDevice();
		const fake = fakeSender();
		const notifier = new PushNotifier(state, fake.factory);
		expect(await notifier.release(state.devices())).toEqual([]);
		expect(fake.sent).toHaveLength(0);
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
		const reports = await notifier.test(open(0));
		expect(asked).toEqual([undefined]);
		expect(reports.map(report => report.device)).toEqual(["iPhone"]);
		expect(fake.sent[0]!.target.relay).toBe(RELAY);
	});

	test("a credential the relay forgot is dropped, the token kept; a 402 explains the subscription", async () => {
		const state = await testState();
		state.addDevice({ deviceId: "phone-0001", name: "iPhone", publicKey: "k", pairedAt: "" });
		state.setPush("phone-0001", { ...TARGET, relay: RELAY });
		const unpaid = new PushNotifier(state, fakeSender([{ ok: false, status: 402, reason: "subscription_required" }]).factory);
		await unpaid.test(open(0));
		expect(unpaid.lastError).toContain("Pied Pager Plus");
		expect(state.device("phone-0001")!.push?.relay).toBe(RELAY);

		const forgot = new PushNotifier(state, fakeSender([{ ok: false, status: 401, reason: "unknown_credential" }]).factory);
		await forgot.test(open(0));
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
		await racing.test(open(0));
		expect(state.device("phone-0001")!.push?.relay).toBe(fresh);
	});
});
