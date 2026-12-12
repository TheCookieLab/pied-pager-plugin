import { describe, expect, test } from "bun:test";
import { createAskTool } from "../../../omp/ask";
import { RequestBook } from "../../../core/requests";
import type { PairedDevice } from "../../../core/state";
import { FORM, TestDevice } from "../../helpers";

/** A stand-in for OMP's dialog: settles when the test answers locally, or rejects when aborted. */
function fakeContext(options: { hasUI?: boolean } = {}) {
	let answerLocally!: (result: unknown) => void;
	let cancelLocally!: () => void;
	const calls: { signal?: AbortSignal }[] = [];
	const notes: string[] = [];
	const ctx = {
		hasUI: options.hasUI ?? true,
		cwd: "/work/my-app",
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => "session-1" },
		abort: () => {},
		ui: { notify: (text: string) => notes.push(text) },
		invokeTool: (_params: unknown, { signal }: { signal?: AbortSignal }) => {
			calls.push({ signal });
			return new Promise((resolve, reject) => {
				answerLocally = resolve;
				cancelLocally = () => reject(new Error("Ask input was cancelled"));
				signal?.addEventListener("abort", () => reject(new Error("Ask input was cancelled")), { once: true });
			});
		},
	};
	return { ctx, calls, notes, answerLocally: (r: unknown) => answerLocally(r), cancelLocally: () => cancelLocally() };
}

async function setup(withBook = true) {
	const book = new RequestBook({ hostId: "h", hostName: "Mac" });
	const remote: string[] = [];
	const tool = createAskTool({
		book: () => (withBook ? book : undefined),
		hostName: () => "Mac",
		timeoutMs: () => 60_000,
		onRemoteAnswer: (name, ctx) => {
			remote.push(name);
			ctx.ui.notify(`Answered on ${name}`, "info");
		},
	});
	const device = await TestDevice.create();
	const paired: PairedDevice = { deviceId: device.deviceId, name: "Watch", publicKey: device.publicKey, pairedAt: "" };
	const run = (ctx: unknown, signal?: AbortSignal) =>
		(tool.execute as (...args: unknown[]) => Promise<any>)("call-1", { html: FORM }, signal, undefined, ctx);
	return { book, tool, device, paired, remote, run };
}

const tick = () => Bun.sleep(1);

describe("ask tool", () => {
	test("offers the model exactly OMP's ask", async () => {
		const { tool } = await setup();
		expect(tool.name).toBe("ask");
		expect(tool.description.length).toBeGreaterThan(20);
		expect(tool.parameters).toBeDefined();
	});

	test("a device answer closes the dialog and becomes the result", async () => {
		const { book, device, paired, remote, run } = await setup();
		const fake = fakeContext();
		const pending = run(fake.ctx);
		await tick();
		const [request] = book.open();
		expect(request).toMatchObject({ origin: { project: "my-app", sessionId: "session-1", subagent: false } });
		expect(request!.expiresAt).not.toBeNull();

		const receipt = await book.submit(await device.submission(request!.requestId, 1, { db: "sqlite" }), paired);
		expect(receipt.status).toBe("accepted");
		const result = await pending;
		expect(result.content[0].text).toBe(`User answers:\n${JSON.stringify({ db: "sqlite", notes: "" }, null, 2)}`);
		expect(result.details.piedPager).toEqual({ deviceName: "Watch" });
		expect(fake.calls[0]!.signal!.aborted).toBe(true);
		expect(remote).toEqual(["Watch"]);
		expect(fake.notes).toEqual(["Answered on Watch"]);
	});

	test("answering in the terminal closes the request for devices", async () => {
		const { book, run } = await setup();
		const fake = fakeContext();
		const pending = run(fake.ctx);
		await tick();
		const requestId = book.open()[0]!.requestId;
		const native = { content: [{ type: "text", text: "User answers: …" }], details: { answers: [{ name: "db" }] } };
		fake.answerLocally(native);
		expect(await pending).toBe(native);
		expect(book.get(requestId)).toMatchObject({ state: "accepted", acceptedBy: { kind: "local", hostName: "Mac", timedOut: false } });
	});

	test("a timeout in the terminal is recorded as such", async () => {
		const { book, run } = await setup();
		const fake = fakeContext();
		const pending = run(fake.ctx);
		await tick();
		const requestId = book.open()[0]!.requestId;
		fake.answerLocally({ content: [], details: { answers: [], timedOut: true } });
		await pending;
		expect(book.get(requestId)!.acceptedBy).toEqual({ kind: "local", hostName: "Mac", timedOut: true });
	});

	test("cancelling in the terminal cancels the request and keeps OMP's error", async () => {
		const { book, run } = await setup();
		const fake = fakeContext();
		const pending = run(fake.ctx);
		await tick();
		const requestId = book.open()[0]!.requestId;
		fake.cancelLocally();
		await expect(pending).rejects.toThrow("cancelled");
		expect(book.get(requestId)!.state).toBe("cancelled");
	});

	test("an interrupted turn cancels the request", async () => {
		const { book, run } = await setup();
		const fake = fakeContext();
		const turn = new AbortController();
		const pending = run(fake.ctx, turn.signal);
		await tick();
		const requestId = book.open()[0]!.requestId;
		turn.abort();
		await expect(pending).rejects.toThrow();
		expect(book.get(requestId)!.state).toBe("cancelled");
	});

	test("a validation error from OMP cancels the request", async () => {
		const { book, run } = await setup();
		const fake = fakeContext();
		const pending = run(fake.ctx);
		await tick();
		const requestId = book.open()[0]!.requestId;
		fake.answerLocally({ content: [{ type: "text", text: "Error" }], details: { answers: [] } });
		await pending;
		expect(book.get(requestId)!.state).toBe("cancelled");
	});

	test("without a UI, or before the extension is ready, OMP's ask runs alone", async () => {
		for (const [hasUI, withBook] of [
			[false, true],
			[true, false],
		] as const) {
			const { book, run } = await setup(withBook);
			const fake = fakeContext({ hasUI });
			const pending = run(fake.ctx);
			await tick();
			expect(book.open()).toEqual([]);
			fake.answerLocally({ content: [], details: { answers: [{}] } });
			await pending;
		}
	});
});
