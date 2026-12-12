import { describe, expect, test } from "bun:test";
import type { PairedDevice } from "../../../core/state";
import { RequestBook } from "../../../core/requests";
import { createAskTool, devicesNote } from "../../../pi/ask";
import { TestDevice } from "../../helpers";
import { ARGS, fakeDialogs } from "./fixtures";

async function setup(withBook = true) {
	const book = new RequestBook({ hostId: "h", hostName: "Mac" });
	const remote: string[] = [];
	const tool = createAskTool({
		book: () => (withBook ? book : undefined),
		hostName: () => "Mac",
		onRemoteAnswer: (name, ctx) => {
			remote.push(name);
			ctx.ui.notify(`Answered on ${name}`, "info");
		},
	});
	const device = await TestDevice.create();
	const paired: PairedDevice = { deviceId: device.deviceId, name: "Watch", publicKey: device.publicKey, pairedAt: "" };
	const dialogs = fakeDialogs();
	const ctx = { hasUI: true, cwd: "/work/my-app", sessionManager: { getSessionId: () => "session-1" }, ui: dialogs.ui };
	const run = (args: unknown = ARGS, signal?: AbortSignal, context: unknown = ctx) =>
		(tool.execute as (...args: unknown[]) => Promise<any>)("call-1", args, signal, undefined, context);
	return { book, tool, device, paired, remote, run, dialogs };
}

describe("Pi ask tool", () => {
	test("is offered to the model as ask", async () => {
		const { tool } = await setup();
		expect(tool.name).toBe("ask");
		expect(tool.exposure).toBe("model-only");
		expect(tool.description).toContain("recommended");
	});

	test("a device answer closes the terminal dialog and becomes the result", async () => {
		const { book, device, paired, remote, run, dialogs } = await setup();
		const pending = run();
		const first = await dialogs.dialog(0);
		const [request] = book.open();
		expect(request).toMatchObject({ origin: { project: "my-app", sessionId: "session-1", subagent: false }, expiresAt: null });
		expect(request!.form.fields.map(field => field.name)).toEqual(["db", "extras", "name"]);

		const answer = { db: "sqlite", extras: [], name: "shop" };
		expect((await book.submit(await device.submission(request!.requestId, 1, answer), paired)).status).toBe("accepted");
		const result = await pending;
		expect(result.content[0].text).toBe(`User answers:\n${JSON.stringify(answer, null, 2)}`);
		expect(result.details.piedPager).toEqual({ deviceName: "Watch" });
		expect(first.signal!.aborted).toBe(true);
		expect(remote).toEqual(["Watch"]);
		expect(dialogs.notes).toEqual(["Answered on Watch"]);
	});

	test("answering in the terminal closes the request for devices", async () => {
		const { book, run, dialogs } = await setup();
		const pending = run({ questions: [ARGS.questions[0]] });
		(await dialogs.dialog(0)).answer("Postgres (recommended) — Scales later");
		const result = await pending;
		expect(result.details.answers).toEqual({ db: "postgres" });
		const [closed] = book.closedIds();
		expect(book.get(closed!)).toMatchObject({ state: "accepted", acceptedBy: { kind: "local", hostName: "Mac", timedOut: false } });
	});

	test("closing the dialog cancels the request and tells the model", async () => {
		const { book, run, dialogs } = await setup();
		const pending = run();
		await dialogs.dialog(0);
		const requestId = book.open()[0]!.requestId;
		dialogs.opened[0]!.answer(undefined);
		expect((await pending).content[0].text).toBe("The user closed the question without answering.");
		expect(book.get(requestId)!.state).toBe("cancelled");
	});

	test("an interrupted turn cancels the request", async () => {
		const { book, run, dialogs } = await setup();
		const turn = new AbortController();
		const pending = run(ARGS, turn.signal);
		await dialogs.dialog(0);
		const requestId = book.open()[0]!.requestId;
		turn.abort(new Error("Interrupted"));
		await expect(pending).rejects.toThrow("Interrupted");
		expect(book.get(requestId)!.state).toBe("cancelled");
	});

	test("before the extension is ready, the terminal asks alone", async () => {
		const { book, run, dialogs } = await setup(false);
		const pending = run({ questions: [ARGS.questions[2]] });
		(await dialogs.dialog(0)).answer("shop");
		expect((await pending).details.answers).toEqual({ name: "shop" });
		expect(book.open()).toEqual([]);
	});

	test("bad arguments and sessions without a UI are reported to the model", async () => {
		const { run, dialogs } = await setup();
		await expect(run({ questions: [] })).rejects.toThrow("at least one");
		await expect(run(ARGS, undefined, { hasUI: false, ui: dialogs.ui })).rejects.toThrow("interactive");
	});
});

describe("Pi ask dialog note", () => {
	test("tells the user which paired devices can answer too", () => {
		expect(devicesNote([])).toBeUndefined();
		expect(devicesNote(["iPhone"])).toBe("📟 Also on iPhone. Answer wherever's handy.");
		expect(devicesNote(["iPhone", "Watch"])).toBe("📟 Also on iPhone or Watch. Answer wherever's handy.");
		expect(devicesNote(["A", "B", "C", "D"])).toBe("📟 Also on A, B, or 2 more. Answer wherever's handy.");
	});

	test("never promises a device that can't reach this computer", () => {
		expect(devicesNote(["iPhone"], "unreachable")).toContain("can't reach this computer right now");
		expect(devicesNote(["iPhone"], "unreachable")).not.toContain("Also on");
		// Still starting: say nothing rather than guess.
		expect(devicesNote(["iPhone"], "unknown")).toBeUndefined();
		expect(devicesNote([], "unreachable")).toBeUndefined();
	});
});
