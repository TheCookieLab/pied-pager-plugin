/**
 * The automatic stages of the end-to-end suite (`bun run e2e`), which need nobody holding a phone:
 *
 * - `host`: a throwaway computer on loopback and a simulated iPhone run every scenario over real HTTPS and
 *   the signed event stream, then poke the device API with the things an attacker would try.
 * - `relay`: the push relay (staging unless told otherwise) is called through the plugin's own relay
 *   client: sign-up, a page that APNs must judge, the Plus check, sign-out, and the requests it must refuse.
 *
 * Dev-only: `dev/` is left out of the npm package.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { uuidv7 } from "../core/crypto";
import { Follower, followTarget } from "../core/follow";
import { Bridge } from "../core/hub";
import { openPreview, PREVIEW_SEALED_LENGTH } from "../core/preview";
import type { PendingRequest } from "../core/protocol";
import { type ApnsMessage, describeFailure, finishedMessage, type PushResult, type PushSender, questionMessage, RELAY_CREDENTIAL, RelayClient, relayRequest } from "../core/push";
import { RequestBook } from "../core/requests";
import { SessionStore, SessionTracker } from "../core/sessions";
import { HostState, type PushRegistration } from "../core/state";
import type { TranscriptEntry } from "../core/transcript";
import { runScenarios, type ScenarioResult } from "./runner";
import { type Scenario, SCENARIOS } from "./scenarios";
import { SimDevice } from "./sim-device";

export interface Check {
	name: string;
	ok: boolean;
	detail?: string;
}

export const STAGING_RELAY = "https://pied-pager-relay-staging.pied-pager-relay.workers.dev";
export const PRODUCTION_RELAY = "https://relay.piedpager.com";

function check(name: string, ok: boolean, detail?: string): Check {
	return { name, ok, ...(detail ? { detail } : {}) };
}

// ---------------------------------------------------------------------------------------------
// host

/** Stands in for the relay and records what would have been sent, so the run can check what leaks. */
class RecordingSender implements PushSender {
	readonly sent: Record<string, unknown>[] = [];
	async send(target: PushRegistration, message: ApnsMessage): Promise<PushResult> {
		this.sent.push(relayRequest(message, target.previewKey));
		return { ok: true };
	}
	close(): void {}
}

async function throwawayHost(): Promise<HostState> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pied-pager-e2e-"));
	const port = 20000 + Math.floor(Math.random() * 20000) * 2;
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hostName: "E2E Mac", port, listen: "loopback", answerWindowSeconds: 0 }));
	return HostState.open(home);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until<T>(get: () => T | undefined, timeoutMs = 3000): Promise<T | undefined> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = get();
		if (value !== undefined || Date.now() > deadline) return value;
		await sleep(10);
	}
}

export interface HostStageResult {
	scenarios: ScenarioResult[];
	checks: Check[];
}

export async function hostStage(options: { scenarios?: Scenario[]; log?: (line: string) => void } = {}): Promise<HostStageResult> {
	const log = options.log ?? (() => {});
	const scenarios = options.scenarios ?? SCENARIOS;
	const checks: Check[] = [];
	const state = await throwawayHost();
	const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
	const sender = new RecordingSender();
	// Moves on by hand, so a followed task counts as long enough for a finish banner.
	const clock = { ahead: 0 };
	const sessions = new SessionTracker({ store: new SessionStore(state.home), finishBannerSeconds: () => 30, summaryDelayMs: 10, statusThrottleMs: 0, now: () => Date.now() + clock.ahead });
	const bridge = await Bridge.create(state, book, { sessions, pushSender: () => sender, timing: { pairPollMs: 10, welcomeWaitMs: 50, badgeDebounceMs: 10 } });
	const device = await SimDevice.create();
	let answering = true;
	try {
		await bridge.start();
		const base = bridge.urls()[0];
		if (!base) throw new Error(`the throwaway host isn't serving: ${JSON.stringify(bridge.status())}`);

		// Pairing, as the app does it after scanning the code.
		const { code } = state.createPairingCode();
		const stranger = await SimDevice.create("Stranger");
		const wrongCode = await stranger.call(base, "POST", "/v1/pair", JSON.stringify({ code: "WRONG-CODE", deviceId: stranger.deviceId, deviceName: "x", publicKey: stranger.publicKey, proof: "x" }));
		checks.push(check("pairing refuses a wrong code", wrongCode.status === 403, `HTTP ${wrongCode.status}`));
		await device.pair(base, state.config.hostId, code, bridge.keyFingerprint);
		checks.push(check("pairs with the one-time code and pins the host key", true));
		const reused = await stranger.call(base, "POST", "/v1/pair", JSON.stringify({ code, deviceId: stranger.deviceId, deviceName: "x", publicKey: stranger.publicKey, proof: "x" }));
		checks.push(check("a used pairing code doesn't work twice", reused.status === 403, `HTTP ${reused.status}`));

		// Push sign-up, as the app does it once notifications are allowed (the relay stands in here).
		const credential = `ppr1.${"0".repeat(32)}.${"A".repeat(43)}`;
		// The key the app makes for this pairing, so relayed banners can carry their words sealed.
		const PREVIEW_KEY = randomBytes(32).toString("base64");
		const pushToken = await device.call(base, "POST", "/v1/push-token", JSON.stringify({ token: "ab".repeat(32), environment: "development", topic: "com.thecookielab.piedpager", relay: credential, finished: true, previewKey: PREVIEW_KEY }));
		checks.push(check("registers the device for push banners", pushToken.status === 200 && pushToken.body.registered === true && pushToken.signed, JSON.stringify(pushToken.body)));

		await device.listen(base);
		const snapshot = await until(() => device.events.find(event => event.type === "snapshot"));
		checks.push(check("opens the signed event stream", snapshot !== undefined));

		// The simulated thumb: answers each scenario's question with its sample, at the revision it expects.
		const answered = new Set<string>();
		const thumb = (async () => {
			while (answering) {
				for (const request of device.requests().values()) {
					const scenario = scenarios.find(s => request.toolCallId === `debug-${s.id}`);
					const want = scenario?.expect.kind === "answer" ? (scenario.expect.revision ?? 1) : undefined;
					const key = `${request.requestId}#${request.revision}`;
					if (!scenario?.sample || request.state !== "open" || request.revision !== want || answered.has(key)) continue;
					answered.add(key);
					await device.answer(base, request, scenario.sample);
				}
				await sleep(5);
			}
		})();

		const results = await runScenarios(scenarios, { book, hostName: state.config.hostName, log, timeScale: 0.005, answerTimeoutMs: 5000 });
		answering = false;
		await thumb;

		checks.push(...(await deviceSawChecks(device, results)));
		checks.push(...(await protocolChecks(base, book, device, stranger)));
		checks.push(...(await followChecks(base, state, sessions, clock, device, sender)));
		checks.push(check("every event's signature checks out", device.badSignatures === 0, `${device.badSignatures} bad`));
		checks.push(...privacyChecks(sender.sent, results, state, PREVIEW_KEY));
		return { scenarios: results, checks };
	} finally {
		answering = false;
		device.close();
		sessions.dispose();
		bridge.stop();
		book.endAll();
		fs.rmSync(state.home, { recursive: true, force: true });
	}
}

/** How each scenario's request must end up on the device: answered by it, or closed the way its steps close it. */
function expectedEnd(scenario: Scenario, deviceName: string): { state: string; acceptedBy?: Record<string, unknown>; revision?: number } {
	if (scenario.expect.kind === "answer") return { state: "accepted", acceptedBy: { kind: "device", deviceName }, revision: scenario.expect.revision ?? 1 };
	const last = scenario.steps?.at(-1)?.action;
	if (last === "cancel") return { state: "cancelled" };
	return { state: "accepted", acceptedBy: { kind: "local", timedOut: last === "expire" } };
}

/** The device, not just the agent, has to see every question arrive and end the way it ended. */
async function deviceSawChecks(device: SimDevice, results: ScenarioResult[]): Promise<Check[]> {
	const checks: Check[] = [];
	for (const { scenario, outcome } of results) {
		if (outcome.kind === "skipped") continue;
		const want = expectedEnd(scenario, device.name);
		const matches = (request: PendingRequest) =>
			request.state === want.state &&
			(want.revision === undefined || request.revision === want.revision) &&
			Object.entries(want.acceptedBy ?? {}).every(([key, value]) => (request.acceptedBy as Record<string, unknown> | undefined)?.[key] === value);
		const seen = await until(() => {
			const request = [...device.requests().values()].find(r => r.toolCallId === `debug-${scenario.id}`);
			return request && matches(request) ? request : undefined;
		}, 2000);
		const last = [...device.requests().values()].find(r => r.toolCallId === `debug-${scenario.id}`);
		checks.push(
			check(
				`the device saw ${scenario.id} open, then end as it should`,
				seen !== undefined,
				`wanted ${JSON.stringify(want)}, saw ${last ? JSON.stringify({ state: last.state, revision: last.revision, acceptedBy: last.acceptedBy }) : "nothing"}`,
			),
		);
	}
	return checks;
}

/** What a stranger, a replay or a sloppy client can't get past. */
async function protocolChecks(base: string, book: RequestBook, device: SimDevice, stranger: SimDevice): Promise<Check[]> {
	const checks: Check[] = [];
	const pick = SCENARIOS.find(s => s.id === "pick")!;
	const answers: unknown[] = [];
	const request = book.publish(
		{ question: await pick.question(), toolCallId: "debug-protocol", sessionId: `debug-${uuidv7()}`, project: "proto", subagent: false, expiresAt: null },
		answer => answers.push(answer.data),
	);
	const seen = await until(() => device.requests().get(request.requestId));
	checks.push(check("a new question reaches the device", seen?.state === "open"));

	const unpaired = await stranger.call(base, "GET", "/v1/requests");
	checks.push(check("an unpaired device sees nothing", unpaired.status === 401 && JSON.stringify(unpaired.body).indexOf("Which database") < 0, `HTTP ${unpaired.status}`));

	const forged = await device.headers("GET", "/v1/requests", "");
	forged["x-pp-signature"] = (await stranger.headers("GET", "/v1/requests", ""))["x-pp-signature"]!;
	const badSig = await device.call(base, "GET", "/v1/requests", "", forged);
	checks.push(check("a forged signature is refused", badSig.status === 401 && badSig.body.error === "bad_signature", JSON.stringify(badSig.body)));

	const old = Date.now() - 10 * 60_000;
	const skewed = await device.call(base, "GET", "/v1/requests", "", await device.headers("GET", "/v1/requests", "", old), old);
	checks.push(check("a replayed old request is refused (clock window)", skewed.status === 401 && skewed.body.error === "clock_skew", JSON.stringify(skewed.body)));

	const big = await device.call(base, "POST", "/v1/answers", "x".repeat(300 * 1024));
	checks.push(check("an oversized body is refused", big.status === 413, `HTTP ${big.status}`));

	const unknown = await device.answer(base, { requestId: uuidv7(), revision: 1 }, { db: "SQLite" });
	checks.push(check("an answer to an unknown question is refused", unknown.status === "rejected" && unknown.reason === "unknown_request", JSON.stringify(unknown)));

	const stale = await device.answer(base, { requestId: request.requestId, revision: 7 }, { db: "SQLite" });
	checks.push(check("an answer to an old revision is refused", stale.status === "rejected" && stale.reason === "stale_revision", JSON.stringify(stale)));

	const invalid = await device.answer(base, request, { db: "Oracle" });
	checks.push(check("an option the question never offered is refused", invalid.status === "rejected" && invalid.reason === "invalid_answer", JSON.stringify(invalid)));

	const key = uuidv7();
	const accepted = await device.answer(base, request, { db: "SQLite" }, key);
	checks.push(check("a good answer is accepted and reaches the agent", accepted.status === "accepted" && answers.length === 1, JSON.stringify(accepted)));
	const retried = await device.answer(base, request, { db: "SQLite" }, key);
	checks.push(check("retrying the same answer is safe (same receipt)", JSON.stringify(retried) === JSON.stringify(accepted) && answers.length === 1));
	const second = await device.answer(base, request, { db: "MySQL" });
	checks.push(check("a second, different answer is refused", second.status === "rejected" && second.reason === "already_answered", JSON.stringify(second)));
	const closed = await until(() => (device.requests().get(request.requestId)?.state === "accepted" ? true : undefined));
	checks.push(check("the device hears that it was answered", closed === true));
	return checks;
}

/**
 * Follow through as the device sees it, with a real Git project and a stand-in for the agent: a late edit it is
 * sent back for, then a recheck that keeps failing after an answer.
 */
async function followChecks(base: string, state: HostState, sessions: SessionTracker, clock: { ahead: number }, device: SimDevice, sender: RecordingSender): Promise<Check[]> {
	const checks: Check[] = [];
	const work = fs.mkdtempSync(path.join(state.home, "csv-import-"));
	const edit = (text: string) => fs.writeFileSync(path.join(work, "csv.js"), text);
	fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "csv-import", scripts: { test: "node --test" } }));
	edit("// start\n");
	for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "start"]]) execFileSync("git", args, { cwd: work });

	const before = await device.call(base, "POST", "/v1/plus", JSON.stringify({ until: null }));
	const refused = !state.plusLive();
	const until24h = new Date(Date.now() + 86_400_000).toISOString();
	const plus = await device.call(base, "POST", "/v1/plus", JSON.stringify({ until: until24h }));
	checks.push(check("the device says how long Plus lasts", before.status === 200 && refused && plus.body.until === until24h && state.plusLive(), JSON.stringify(plus.body)));

	const target = await followTarget(work);
	if (typeof target === "string") return [...checks, check("follows a Git project", false, target)];
	const follower = new Follower({ session: sessions, plus: () => state.plusLive() });
	sessions.follower = follower;
	const entries: TranscriptEntry[] = [];
	sessions.start({ sessionId: "e2e-follow", agent: "omp", project: "csv-import", title: () => "CSV imports", entries: () => entries });

	let calls = 0;
	const npmTest = async (reading: "passed" | "failed") => {
		const id = `call-${++calls}`;
		await follower.commandStarted(id, "npm test", work);
		await follower.commandEnded(id, reading === "failed" ? { reading, code: 1, output: "1 failed" } : { reading });
	};
	const list = () => follower.plan({ outcomes: [{ id: "import", outcome: "Files still import", check: "npm test" }] }, work);
	const begin = async (words: string) => {
		follower.start(target, false);
		await follower.opening();
		entries.push({ type: "message", id: `u-${entries.length}`, timestamp: new Date().toISOString(), message: { role: "user", content: words } });
		follower.runStarted();
		follower.prompted();
		sessions.runStart();
		await list();
	};
	const stopping = () => follower.stopping({ continues: false, otherOwner: false });
	const settle = async () => {
		clock.ahead += 60_000;
		await follower.settled({ aborted: false, continues: false });
		sessions.runEnd();
	};
	/** What the stream last said about the session, once the task ended. */
	const outcome = () =>
		until(() => {
			const seen = device.events.findLast(event => event.type === "session" && event.session.sessionId === "e2e-follow");
			return seen?.type === "session" && seen.session.state === "resting" && seen.session.follow?.state !== "following" ? seen.session.follow : undefined;
		});
	const finishes = () => sender.sent.filter(push => push.kind === "finished").length;

	await begin("Quoted commas break imports. Fix that and run npm test.");
	await npmTest("passed");
	edit("// a late edit\n");
	const reminder = await stopping();
	await npmTest("passed");
	const second = await stopping();
	await settle();
	const passed = await outcome();
	checks.push(check("a late edit sends the agent back once", reminder !== undefined && second === undefined));
	checks.push(check("the rerun's pass reaches the device", passed?.state === "passed" && passed.steps.join() === "checked,changed,reminded,rechecked" && passed.outcomes?.[0]?.state === "passed", JSON.stringify(passed)));
	await sleep(100);
	checks.push(check("a pass sends no banner", finishes() === 0, `${finishes()} sent`));

	await begin("Use semicolons as the separator.");
	await npmTest("passed");
	await follower.answered("separator");
	follower.messaging();
	await follower.plan({ unchanged: true }, work);
	edit("// a bug\n");
	await npmTest("failed");
	const sentBack = await stopping();
	await npmTest("failed");
	const again = await stopping();
	await settle();
	const failed = await outcome();
	checks.push(check("a failing recheck reaches the device as a failure after the answer", failed?.state === "failed" && failed.afterAnswer && failed.ending === "stalled" && sentBack !== undefined && again === undefined, JSON.stringify(failed)));
	await until(() => (finishes() > 0 ? true : undefined));
	checks.push(check("a failing recheck sends one banner", finishes() === 1, `${finishes()} sent`));
	return checks;
}

/** The relay must never learn the question, the answer, the project or the computer's name. */
function privacyChecks(sent: Record<string, unknown>[], results: ScenarioResult[], state: HostState, previewKey: string): Check[] {
	const questions = sent.filter(push => push.kind === "question");
	// What the relay could read: every plain field, and the raw bytes of each sealed preview.
	const text = JSON.stringify(sent.map(({ preview: _sealed, ...plain }) => plain)) + sent.map(push => Buffer.from(String(push.preview ?? ""), "base64url").toString("latin1")).join("\n");
	// What the device reads once it opens them with its key.
	const opened = questions.map(push => openPreview(String(push.preview ?? ""), previewKey, { hostId: String(push.hostId), kind: "question", id: String(push.requestId) }));
	const sizes = new Set(sent.filter(push => push.preview !== undefined).map(push => String(push.preview).length));
	const secrets = [state.config.hostName, "Pied Pager test", "Which database", "SQLite", "piper", "csv-import", "Quoted commas", "npm test", "Files still import"];
	const leaked = secrets.filter(secret => text.includes(secret));
	const allowed = new Set(["kind", "badge", "requestId", "hostId", "sumBadges", "threadId", "sessionRef", "preview"]);
	const extra = [...new Set(sent.flatMap(push => Object.keys(push)).filter(key => !allowed.has(key)))];
	const answered = results.filter(r => r.outcome.kind !== "skipped").length;
	return [
		check("every new question pages the device", questions.length >= answered, `${questions.length} question pushes for ${answered} questions`),
		check("relayed pushes carry no question, answer, project or computer name", leaked.length === 0 && extra.length === 0, [...leaked, ...extra].join(", ")),
		check(
			"each question's banner rides along sealed, and the device's key opens it to the computer's name",
			questions.length > 0 && opened.every(alert => alert?.subtitle?.includes(state.config.hostName) === true),
			`${opened.filter(Boolean).length} of ${questions.length} opened`,
		),
		check("every sealed banner is the same size", sizes.size === 1 && sizes.has(PREVIEW_SEALED_LENGTH), [...sizes].join(", ")),
	];
}

// ---------------------------------------------------------------------------------------------
// relay

async function call(url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
	const text = await response.text();
	let body: Record<string, unknown> = {};
	try {
		body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
	} catch {
		body = { text };
	}
	return { status: response.status, body };
}

function fakeDeviceToken(): string {
	return [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
}

function sampleRequest(): PendingRequest {
	return {
		requestId: uuidv7(),
		revision: 1,
		fingerprint: "0".repeat(64),
		toolCallId: "debug-relay",
		origin: { hostId: uuidv7(), hostName: "E2E Mac", sessionId: "debug-relay", project: "Pied Pager test", subagent: false },
		form: { context: [], fields: [], cards: [] },
		defaults: {},
		createdAt: new Date().toISOString(),
		expiresAt: null,
		state: "open",
	};
}

/**
 * Checks a deployed relay end to end with a made-up device token, so no real phone is paged: Apple
 * answers BadDeviceToken, which it only does once it has accepted the relay's APNs key. Signs up at
 * most twice (the relay allows 20 a minute per address) and signs out again.
 */
export async function relayStage(baseUrl: string, log: (line: string) => void = () => {}): Promise<Check[]> {
	const relay = baseUrl.replace(/\/$/, "");
	const checks: Check[] = [];
	const client = new RelayClient(relay);
	const register = (environment: string, token = fakeDeviceToken()) =>
		call(`${relay}/v1/registrations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceToken: token, environment }) });
	const target = (credential: string) => ({ token: "00", environment: "development" as const, topic: "com.thecookielab.piedpager", relay: credential, updatedAt: "" });
	const note = (result: PushResult) => (result.ok ? "sent" : `${result.status} ${result.reason}: ${describeFailure(result)}`);

	const health = await call(`${relay}/`);
	checks.push(check("answers its health check", health.status === 200 && health.body.ok === true, JSON.stringify(health.body)));
	log(`relay ${relay}: ${health.status}`);

	const anonymous = await call(`${relay}/v1/pushes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "test", badge: 0 }) });
	checks.push(check("refuses a page with no credential", anonymous.status === 401, `HTTP ${anonymous.status}`));
	const forged = await client.send(target(`ppr1.${"f".repeat(32)}.${"A".repeat(43)}`), questionMessage(sampleRequest(), 1, false));
	checks.push(check("refuses a made-up credential", !forged.ok && forged.status === 401 && forged.reason === "unknown_credential", note(forged)));
	const badToken = await call(`${relay}/v1/registrations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceToken: "not-hex", environment: "development" }) });
	checks.push(check("refuses a sign-up without a real-looking device token", badToken.status === 400, `HTTP ${badToken.status}`));

	// An Xcode build's sign-up: free paging where the relay allows it (staging does).
	const dev = await register("development");
	const devCredential = typeof dev.body.credential === "string" ? dev.body.credential : "";
	checks.push(check("signs up a device and hands back a credential", dev.status === 201 && RELAY_CREDENTIAL.test(devCredential), `HTTP ${dev.status} entitled=${dev.body.entitled} via=${dev.body.via}`));
	if (devCredential) {
		const malformed = await call(`${relay}/v1/pushes`, { method: "POST", headers: { authorization: `Bearer ${devCredential}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "question", badge: -1 }) });
		checks.push(check("refuses a malformed page", malformed.status === 400, `HTTP ${malformed.status}`));
		// A relay from before finish banners refuses the kind itself and never mentions sessionRef.
		const nameless = await call(`${relay}/v1/pushes`, { method: "POST", headers: { authorization: `Bearer ${devCredential}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "finished", badge: 0, hostId: uuidv7() }) });
		checks.push(check("knows finish banners, and refuses one that names no session", nameless.status === 400 && String(nameless.body.message).includes("sessionRef"), `HTTP ${nameless.status} ${nameless.body.message}`));
		if (dev.body.entitled) {
			const paged = await client.send(target(devCredential), { ...questionMessage(sampleRequest(), 1, false), hostId: uuidv7() });
			// A made-up token: Apple must get as far as judging the token, which means it took the relay's key.
			checks.push(check("pages through APNs (Apple accepts the relay's key, rejects the made-up token)", !paged.ok && paged.status === 410 && paged.reason === "device_gone", note(paged)));
			const after = await client.send(target(devCredential), questionMessage(sampleRequest(), 1, false));
			checks.push(check("forgets a device APNs says is gone", !after.ok && after.status === 401, note(after)));
		} else {
			// Production once Xcode builds stop getting Plus for free: nothing to page with, which is the point.
			checks.push(check("development builds don't page for free here, so the APNs check is skipped", true));
			await call(`${relay}/v1/registrations`, { method: "DELETE", headers: { authorization: `Bearer ${devCredential}` } });
		}
	}

	// An App Store build that never bought Plus and has no trial: no banners.
	const store = await register("production");
	const storeCredential = typeof store.body.credential === "string" ? store.body.credential : "";
	checks.push(check("signs up an App Store build without Plus as not entitled", store.status === 201 && store.body.entitled === false, `HTTP ${store.status} entitled=${store.body.entitled}`));
	if (storeCredential) {
		const refused = await client.send(target(storeCredential), questionMessage(sampleRequest(), 1, false));
		checks.push(check("won't page without Plus, and says why", !refused.ok && refused.status === 402 && refused.reason === "subscription_required", note(refused)));
		const finish = finishedMessage({ sessionId: uuidv7(), project: "Pied Pager test", said: "" }, { hostId: uuidv7(), hostName: "E2E Mac" }, 0, false);
		const unpaid = await client.send(target(storeCredential), finish);
		checks.push(check("won't page for a finish without Plus either", !unpaid.ok && unpaid.status === 402 && unpaid.reason === "subscription_required", note(unpaid)));
		// A relay from before sealed previews ignores the field and gets as far as asking for Plus.
		const unsealed = await call(`${relay}/v1/pushes`, {
			method: "POST",
			headers: { authorization: `Bearer ${storeCredential}`, "content-type": "application/json" },
			body: JSON.stringify({ kind: "question", badge: 0, requestId: uuidv7(), hostId: uuidv7(), preview: "not sealed" }),
		});
		checks.push(check("knows sealed banner previews, and refuses one that isn't sealed text", unsealed.status === 400 && String(unsealed.body.message).includes("preview"), `HTTP ${unsealed.status} ${unsealed.body.message}`));
		const signOut = await call(`${relay}/v1/registrations`, { method: "DELETE", headers: { authorization: `Bearer ${storeCredential}` } });
		checks.push(check("signs a device out", signOut.status === 204, `HTTP ${signOut.status}`));
		const gone = await client.send(target(storeCredential), questionMessage(sampleRequest(), 1, false));
		checks.push(check("a signed-out credential stops working", !gone.ok && gone.status === 401, note(gone)));
	}
	return checks;
}
