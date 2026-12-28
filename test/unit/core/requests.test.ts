import { beforeEach, describe, expect, test } from "bun:test";
import { parseAsk } from "../../../omp/form";
import { permissionPrompt, permissionQuestion } from "../../../core/permission";
import { practiceQuestion } from "../../../core/practice";
import { RELINK_WINDOW_MS, type RemoteAnswer, RequestBook } from "../../../core/requests";
import type { PairedDevice } from "../../../core/state";
import { FORM, TestDevice } from "../../helpers";

let clock = Date.parse("2026-12-02T12:00:00Z");
let book: RequestBook;
let device: TestDevice;
let paired: PairedDevice;
let remote: RemoteAnswer[];

function publish(sessionId = "s1", html = FORM) {
	return book.publish(
		{ question: parseAsk(html)!, toolCallId: "t", sessionId, project: "proj", subagent: false, expiresAt: null },
		answer => remote.push(answer),
	);
}

beforeEach(async () => {
	book = new RequestBook({ hostId: "h", hostName: "Mac" }, () => clock);
	device = device ?? (await TestDevice.create());
	paired = { deviceId: device.deviceId, name: device.name, publicKey: device.publicKey, pairedAt: "" };
	remote = [];
});

describe("request book", () => {
	test("accepts a valid answer once and hands it to the ask", async () => {
		const request = publish();
		const receipt = await book.submit(await device.submission(request.requestId, 1, { db: "sqlite" }), paired);
		expect(receipt.status).toBe("accepted");
		expect(remote).toHaveLength(1);
		expect(remote[0]!.data).toEqual({ db: "sqlite", notes: "" });
		expect(book.get(request.requestId)!.acceptedBy).toEqual({ kind: "device", deviceId: device.deviceId, deviceName: device.name });

		const second = await book.submit(await device.submission(request.requestId, 1, { db: "postgres" }), paired);
		expect(second).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(remote).toHaveLength(1);
	});

	test("a retry with the same key gets the same receipt", async () => {
		const request = publish();
		const submission = await device.submission(request.requestId, 1, { db: "sqlite" }, "key-1");
		const first = await book.submit(submission, paired);
		expect(await book.submit(submission, paired)).toEqual(first);
		expect(remote).toHaveLength(1);
	});

	test("rejects unpaired devices, bad signatures and malformed answers", async () => {
		const request = publish();
		const submission = await device.submission(request.requestId, 1, { db: "sqlite" });
		expect(await book.submit(submission, undefined)).toMatchObject({ reason: "unpaired_device" });
		expect(await book.submit({ ...submission, deviceId: "other" }, paired)).toMatchObject({ reason: "unpaired_device" });
		expect(await book.submit({ ...submission, dataJson: '{"db":"postgres"}' }, paired)).toMatchObject({ reason: "invalid_answer" });
		const bad = await device.submission(request.requestId, 1, { nope: 1 });
		expect(await book.submit(bad, paired)).toMatchObject({ reason: "invalid_answer", errors: { nope: expect.any(String) } });
		const notJson = await device.submission(request.requestId, 1, "x");
		expect(await book.submit({ ...notJson }, paired)).toMatchObject({ reason: "invalid_answer" });
		expect(book.get(request.requestId)!.state).toBe("open");
	});

	test("unknown requests and stale revisions", async () => {
		expect(await book.submit(await device.submission("missing", 1, {}), paired)).toMatchObject({ reason: "unknown_request" });
		const request = publish();
		expect(await book.submit(await device.submission(request.requestId, 2, { db: "sqlite" }), paired)).toMatchObject({
			reason: "stale_revision",
			current: { revision: 1, state: "open" },
		});
	});

	test("a new ask in the same session supersedes the open one", async () => {
		const first = publish();
		const second = publish();
		expect(second.requestId).not.toBe(first.requestId);
		expect(await book.submit(await device.submission(first.requestId, 1, { db: "sqlite" }), paired)).toMatchObject({
			reason: "superseded",
		});
		expect(book.open().map(request => request.requestId)).toEqual([second.requestId]);
	});

	test("asks in other sessions stay open side by side", () => {
		publish("s1");
		publish("s2");
		expect(book.open()).toHaveLength(2);
	});

	test("a re-ask after a cancel continues the same request", () => {
		const first = publish();
		book.close(first.requestId, "cancelled");
		clock += 60_000;
		const same = publish();
		expect(same.requestId).toBe(first.requestId);
		expect(same.revision).toBe(1);
		book.close(same.requestId, "cancelled");
		const changed = publish("s1", FORM.replace("SQLite", "MySQL"));
		expect(changed.requestId).toBe(first.requestId);
		expect(changed.revision).toBe(2);
		expect(changed.createdAt).toBe(first.createdAt);
	});

	test("no relink after the window or after an answer", async () => {
		const first = publish();
		book.close(first.requestId, "cancelled");
		clock += RELINK_WINDOW_MS + 1;
		expect(publish().requestId).not.toBe(first.requestId);
		const answered = book.open()[0]!;
		await book.submit(await device.submission(answered.requestId, 1, { db: "sqlite" }), paired);
		expect(publish().requestId).not.toBe(answered.requestId);
	});

	test("ending a session closes its requests and tells subscribers", async () => {
		const seen: string[] = [];
		book.subscribe(request => seen.push(request.state));
		const request = publish("s1");
		publish("s2");
		book.endSession("s1");
		expect(book.get(request.requestId)!.state).toBe("session_ended");
		expect(await book.submit(await device.submission(request.requestId, 1, { db: "sqlite" }), paired)).toMatchObject({
			reason: "session_ended",
		});
		book.endAll();
		expect(book.open()).toEqual([]);
		expect(seen).toEqual(["open", "open", "session_ended", "session_ended"]);
	});

	test("copies handed out cannot change the book", () => {
		const request = publish();
		request.state = "accepted";
		expect(book.get(request.requestId)!.state).toBe("open");
	});
});

describe("practice questions in the book", () => {
	const practice = (sessionId: string) =>
		book.publish({ question: practiceQuestion(), practice: true, toolCallId: "practice", sessionId, project: "Practice", subagent: false, expiresAt: null }, answer => remote.push(answer));

	test("are marked, and no other request is", () => {
		expect(practice("practice-1")).toMatchObject({ practice: true, revision: 1, state: "open", origin: { project: "Practice" } });
		expect(publish()).not.toHaveProperty("practice");
	});

	test("never replace or continue a session's question, even under its session id", () => {
		const question = publish("s1");
		const tried = practice("s1");
		expect(book.open().map(request => request.requestId)).toEqual([question.requestId, tried.requestId]);
		// A new question in that session replaces the question, not the practice one.
		const next = publish("s1", FORM.replace("Which database?", "Which cache?"));
		expect(book.get(question.requestId)!.state).toBe("superseded");
		expect(book.get(tried.requestId)!.state).toBe("open");
		// And a cancelled practice question is over: the session's next ask starts fresh.
		book.close(next.requestId, "accepted");
		book.close(tried.requestId, "cancelled");
		const again = practice("s1");
		expect(again.requestId).not.toBe(tried.requestId);
		expect(publish("s1").requestId).not.toBe(tried.requestId);
	});

	test("take one answer: a second device, a late reply and a replay get no second receipt", async () => {
		const tried = practice("practice-1");
		const watch = await TestDevice.create("Apple Watch");
		const pairedWatch: PairedDevice = { deviceId: watch.deviceId, name: watch.name, publicKey: watch.publicKey, pairedAt: "" };
		const first = await device.submission(tried.requestId, 1, { drink: "tea" }, "key-1");
		const receipt = await book.submit(first, paired);
		expect(receipt.status).toBe("accepted");
		expect(await book.submit(await watch.submission(tried.requestId, 1, { drink: "coffee" }), pairedWatch)).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(await book.submit(await device.submission(tried.requestId, 1, { drink: "coffee" }, "key-2"), paired)).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(await book.submit(first, paired)).toEqual(receipt);
		expect(remote.map(answer => answer.data)).toEqual([{ drink: "tea" }]);
	});

	test("an answer after it expired is turned away", async () => {
		const tried = practice("practice-1");
		book.close(tried.requestId, "expired");
		expect(await book.submit(await device.submission(tried.requestId, 1, { drink: "tea" }), paired)).toMatchObject({ status: "rejected" });
		expect(remote).toEqual([]);
	});
});

describe("permission prompts in the book", () => {
	const prompt = (command: string) =>
		permissionPrompt({
			tool: "bash",
			text: `Allow tool: bash\nCommand: ${command}`,
			choices: [
				{ id: "once", label: "Approve", role: "approve", lasting: false },
				{ id: "deny", label: "Deny", role: "deny", lasting: false },
			],
		});
	function publishPermission(command: string, settle?: (answer: RemoteAnswer) => boolean, sessionId = "s1") {
		const permission = prompt(command);
		return book.publish(
			{ question: permissionQuestion(permission), permission, toolCallId: `t-${command}`, sessionId, project: "proj", subagent: false, expiresAt: null },
			answer => remote.push(answer),
			settle,
		);
	}

	test("travel as their own kind, with the prompt and an empty form", () => {
		const request = publishPermission("ls");
		expect(request).toMatchObject({ kind: "permission", revision: 1, state: "open", permission: { tool: "bash", lines: ["Command: ls"] }, form: { fields: [] } });
		expect(publish("s2").kind).toBeUndefined();
	});

	test("never replace or continue anything: each prompt is a request of its own", () => {
		const question = publish();
		const first = publishPermission("ls");
		const second = publishPermission("pwd");
		expect(book.open().map(request => request.requestId)).toEqual([question.requestId, first.requestId, second.requestId]);

		// A new question replaces the open question, and leaves the prompts alone.
		const next = publish("s1", FORM.replace("Which database?", "Which cache?"));
		expect(book.get(question.requestId)!.state).toBe("superseded");
		expect(book.open().map(request => request.requestId)).toEqual([first.requestId, second.requestId, next.requestId]);

		// A cancelled prompt is over: asking again shortly after starts a new request, not revision 2.
		book.close(first.requestId, "cancelled");
		const again = publishPermission("ls");
		expect(again.requestId).not.toBe(first.requestId);
		expect(again.revision).toBe(1);
		// And a question asked right after a cancelled prompt doesn't pick the prompt up either.
		book.close(next.requestId, "cancelled");
		book.close(again.requestId, "cancelled");
		expect(publish().requestId).toBe(next.requestId);
	});

	test("the harness has the last word on a device's answer", async () => {
		const settled: unknown[] = [];
		let takes = false;
		const request = publishPermission("ls", answer => {
			settled.push(answer.data);
			return takes;
		});
		// Refused by the harness (it settled the prompt a moment ago): nothing is accepted.
		const turnedAway = await book.submit(await device.submission(request.requestId, 1, { choice: "once" }), paired);
		expect(turnedAway).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(remote).toEqual([]);
		expect(book.get(request.requestId)!.state).toBe("open");

		// A bad answer never reaches the harness at all.
		expect(await book.submit(await device.submission(request.requestId, 1, { choice: "always" }), paired)).toMatchObject({ status: "rejected", reason: "invalid_answer" });
		expect(settled).toEqual([{ choice: "once" }]);

		takes = true;
		const accepted = await book.submit(await device.submission(request.requestId, 1, { choice: "deny" }, "key"), paired);
		expect(accepted.status).toBe("accepted");
		expect(remote.map(answer => answer.data)).toEqual([{ choice: "deny" }]);
		// The retry is answered from the receipt: the harness isn't asked twice.
		expect(await book.submit(await device.submission(request.requestId, 1, { choice: "deny" }, "key"), paired)).toEqual(accepted);
		expect(settled).toEqual([{ choice: "once" }, { choice: "deny" }]);
	});
});
