import { beforeEach, describe, expect, test } from "bun:test";
import { parseAsk } from "../../../omp/form";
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
