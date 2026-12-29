import { afterEach, describe, expect, test } from "bun:test";
import { Bridge } from "../../core/hub";
import { parseAsk } from "../../omp/form";
import type { WireSession } from "../../core/protocol";
import { RequestBook } from "../../core/requests";
import { SessionStore, SessionTracker } from "../../core/sessions";
import { HostState } from "../../core/state";
import type { TranscriptEntry } from "../../core/transcript";
import { FAST_TIMING, FORM, TestDevice, testState, waitFor } from "../helpers";
import { CREDENTIALS, fakeSender, TOKEN } from "../push-fixtures";
import type { PushSender } from "../../core/push";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** One agent window: its own book, tracker and bridge on a shared home. */
async function agentWindow(state: HostState, sessionId: string, title: string, pushSender?: () => PushSender) {
	const own = await HostState.open(state.home);
	const book = new RequestBook({ hostId: own.config.hostId, hostName: own.config.hostName });
	const tracker = new SessionTracker({ store: new SessionStore(own.home), summarize: () => async () => `${title} is going well. Next it ships.`, finishBannerSeconds: () => 0.001, summaryDelayMs: 5 });
	book.subscribe(request => tracker.question(request.origin.sessionId, request.requestId, request.state === "open"));
	const bridge = await Bridge.create(own, book, { timing: FAST_TIMING, sessions: tracker, pushSender });
	const entries: TranscriptEntry[] = [];
	cleanup.push(() => {
		tracker.dispose();
		bridge.stop();
	});
	await bridge.start();
	tracker.start({ sessionId, agent: "pi", project: "proj", title: () => title, entries: () => entries });
	let turn = 0;
	const run = (prompt: string, reply: string) => {
		turn++;
		entries.push({ type: "message", id: `${sessionId}-u${turn}`, timestamp: new Date().toISOString(), message: { role: "user", content: prompt } });
		tracker.runStart();
		entries.push({ type: "message", id: `${sessionId}-a${turn}`, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: reply }] } });
		tracker.runEnd();
	};
	return { state: own, book, bridge, tracker, run, close: () => { tracker.end(); bridge.stop(); } };
}

async function pairedDevice(state: HostState, base: string) {
	const device = await TestDevice.create();
	const { code } = state.createPairingCode();
	expect((await device.pair(base, state.config.hostId, code)).status).toBe(200);
	return device;
}

describe("finish banners through the hub", () => {
	test("runs in every window page the devices that opted in, until they switch it off", async () => {
		const state = await testState();
		state.saveApns(CREDENTIALS);
		const fake = fakeSender();
		const leader = await agentWindow(state, "s-lead", "Relay rate limits", fake.factory);
		const base = leader.bridge.urls()[0]!;
		const follower = await agentWindow(state, "s-follow", "Site pricing page", fake.factory);
		await waitFor(() => follower.bridge.status().role === "follower" && follower.bridge.urls().length > 0);
		const device = await pairedDevice(state, base);
		const register = (extra: object) => device.call(base, "POST", "/v1/push-token", JSON.stringify({ token: TOKEN, environment: "development", topic: "com.thecookielab.piedpager", ...extra }));
		const finish = async (window: typeof leader) => {
			window.tracker.runStart();
			await Bun.sleep(5);
			window.run("Go on", "Went on. More to come.");
			await Bun.sleep(60);
		};
		expect((await register({ finished: "yes" })).status).toBe(400);

		// An app from before finish banners never says it wants them.
		expect((await register({})).status).toBe(200);
		await finish(leader);
		expect(fake.sent).toHaveLength(0);

		await register({ finished: true });
		await finish(leader);
		await finish(follower);
		expect(fake.sent.map(({ message }) => message.payload.pp)).toEqual([
			{ sessionId: "s-lead", hostId: state.config.hostId },
			{ sessionId: "s-follow", hostId: state.config.hostId },
		]);
		expect(fake.sent[1]!.message.payload.aps).toMatchObject({ badge: 0, alert: { title: "proj has an update", subtitle: "On Test Mac", body: "Went on." } });

		await register({ finished: false });
		expect(state.device(device.deviceId)!.push).toMatchObject({ token: TOKEN, finished: false });
		await finish(follower);
		expect(fake.sent).toHaveLength(2);
	});
});

describe("sessions on the hub", () => {
	test("lists every window's session, streams changes and serves turns from the owner", async () => {
		const state = await testState();
		const leader = await agentWindow(state, "s-lead", "Relay rate limits");
		const base = leader.bridge.urls()[0]!;
		const follower = await agentWindow(state, "s-follow", "Site pricing page");
		await waitFor(() => follower.bridge.status().role === "follower" && follower.bridge.urls().length > 0);
		const device = await pairedDevice(state, base);

		const host = await device.call(base, "GET", "/v1/host");
		expect(host.body.capabilities).toEqual(["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact"]);

		const stream = await device.stream(base);
		cleanup.push(() => stream.close());
		const snapshot = await stream.next("snapshot");
		expect(snapshot.type === "snapshot" && snapshot.sessions).toEqual([]);

		leader.run("Add the limiter", "Added it.");
		follower.run("Rewrite the Plus section", "Rewrote it. Ready for a look.");
		await waitFor(() => stream.events.some(event => event.type === "session" && event.session.sessionId === "s-follow"));
		await waitFor(() => stream.events.some(event => event.type === "session" && event.session.summary === "Site pricing page is going well. Next it ships."));

		const list = await device.call(base, "GET", "/v1/sessions");
		expect(list.status).toBe(200);
		expect(list.signed).toBe(true);
		expect(list.body.sessions.map((session: WireSession) => session.sessionId).sort()).toEqual(["s-follow", "s-lead"]);
		expect(list.body.sessions.find((session: WireSession) => session.sessionId === "s-follow")).toMatchObject({
			agent: "pi", title: "Site pricing page", project: "proj", state: "resting", turns: 1, canPrompt: false,
		});

		const turns = await device.call(base, "GET", "/v1/sessions/s-follow/turns");
		expect(turns.status).toBe(200);
		expect(turns.body).toMatchObject({ sessionId: "s-follow", more: false, turns: [{ turnId: "s-follow-u1", prompt: "Rewrite the Plus section", reply: "Rewrote it. Ready for a look.", from: { kind: "local" } }] });
		expect((await device.call(base, "GET", "/v1/sessions/nope/turns")).status).toBe(404);

		// A reply too long for the page comes cut; asked for by itself, the turn comes whole, from either window.
		const long = `## What changed\n\n${"- another line of the answer\n".repeat(300)}`.trim();
		expect(long.length).toBeGreaterThan(4000);
		for (const [window, id] of [[leader, "s-lead"], [follower, "s-follow"]] as const) {
			window.run("Explain all of it", long);
			const page = await device.call(base, "GET", `/v1/sessions/${id}/turns`);
			expect(page.body.turns[0]).toMatchObject({ turnId: `${id}-u2`, truncated: true });
			expect(page.body.turns[0].reply).toHaveLength(4000);
			const whole = await device.call(base, "GET", `/v1/sessions/${id}/turns/${id}-u2`);
			expect(whole.status).toBe(200);
			expect(whole.signed).toBe(true);
			expect(whole.body).toEqual({ sessionId: id, turn: { ...page.body.turns[0], reply: long, truncated: false } });
			const missing = await device.call(base, "GET", `/v1/sessions/${id}/turns/nope`);
			expect([missing.status, missing.body.error]).toEqual([404, "unknown_turn"]);
		}
		const stranger = await device.call(base, "GET", "/v1/sessions/nope/turns/s-lead-u2");
		expect([stranger.status, stranger.body.error]).toEqual([404, "unknown_session"]);
		// Like every other session route, it takes only a paired device's signature.
		expect((await (await TestDevice.create()).call(base, "GET", "/v1/sessions/s-lead/turns/s-lead-u2")).status).toBe(401);

		// A question puts its session on top as waiting.
		follower.book.publish({ question: parseAsk(FORM)!, toolCallId: "t", sessionId: "s-follow", project: "proj", subagent: false, expiresAt: null }, () => {});
		follower.tracker.runStart();
		await waitFor(() => stream.events.some(event => event.type === "session" && event.session.sessionId === "s-follow" && event.session.state === "waiting"));
		const ordered = await device.call(base, "GET", "/v1/sessions");
		expect(ordered.body.sessions[0].sessionId).toBe("s-follow");

		// The follower's window closes: its session ends, stays listed, and its turns come from disk.
		follower.close();
		await waitFor(() => stream.events.some(event => event.type === "session" && event.session.sessionId === "s-follow" && event.session.state === "ended"));
		const after = await device.call(base, "GET", "/v1/sessions/s-follow/turns");
		expect(after.body.turns.at(-1)).toMatchObject({ prompt: "Rewrite the Plus section" });
		// Its file kept the cut turns only, so the whole one went with the window.
		expect(after.body.turns[0]).toMatchObject({ turnId: "s-follow-u2", truncated: true });
		const gone = await device.call(base, "GET", "/v1/sessions/s-follow/turns/s-follow-u2");
		expect([gone.status, gone.body.error]).toEqual([404, "unknown_turn"]);
		expect(stream.badSignatures).toBe(0);
	});

	test("a window that dies without saying so has its session ended by the leader", async () => {
		const state = await testState();
		const leader = await agentWindow(state, "s-lead", "Lead");
		const base = leader.bridge.urls()[0]!;
		const follower = await agentWindow(state, "s-crash", "Crashy");
		await waitFor(() => follower.bridge.status().role === "follower" && follower.bridge.urls().length > 0);
		const device = await pairedDevice(state, base);
		follower.run("Start", "Started.");
		await waitFor(() => leader.bridge.leading?.listSessions().some(session => session.sessionId === "s-crash"));
		follower.tracker.dispose();
		follower.bridge.stop();
		await waitFor(() => leader.bridge.leading?.listSessions().find(session => session.sessionId === "s-crash")?.state === "ended");
		const list = await device.call(base, "GET", "/v1/sessions");
		expect(list.body.sessions.find((session: WireSession) => session.sessionId === "s-crash")).toMatchObject({ state: "ended", status: "" });
	});

	test("a new leader lists the ended sessions kept on disk", async () => {
		const state = await testState();
		const first = await agentWindow(state, "s-old", "Old work");
		first.run("Do the thing", "Did the thing.");
		first.close();
		const next = await agentWindow(state, "s-new", "New work");
		const base = next.bridge.urls()[0]!;
		const device = await pairedDevice(state, base);
		const list = await device.call(base, "GET", "/v1/sessions");
		expect(list.body.sessions).toEqual([expect.objectContaining({ sessionId: "s-old", state: "ended", title: "Old work" })]);
	});

	test("a leader that crashed leaves its sessions to the next one, which ends those nobody claims", async () => {
		const state = await testState();
		const crashed = await agentWindow(state, "s-crashed", "Crashed lead");
		crashed.run("Start", "Started.");
		// Killed: no end(), so its saved session still says resting.
		crashed.tracker.dispose();
		crashed.bridge.stop();
		const next = await agentWindow(state, "s-next", "Next");
		next.run("Go", "Going.");
		const hub = next.bridge.leading!;
		expect(hub.listSessions().some(session => session.sessionId === "s-crashed")).toBe(false);
		hub.endOrphans();
		const listed = hub.listSessions();
		expect(listed.find(session => session.sessionId === "s-crashed")).toMatchObject({ state: "ended", title: "Crashed lead" });
		// A live window keeps its own session.
		expect(listed.find(session => session.sessionId === "s-next")?.state).toBe("resting");
	});
});
