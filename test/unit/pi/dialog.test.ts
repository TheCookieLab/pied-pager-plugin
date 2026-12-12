import { describe, expect, test } from "bun:test";
import { askInTerminal } from "../../../pi/dialog";
import { buildQuestion } from "../../../pi/questions";
import { ARGS, fakeDialogs } from "./fixtures";

describe("Pi terminal dialog", () => {
	test("asks each question in turn and collects the answers", async () => {
		const { ui, dialog } = fakeDialogs();
		const pending = askInTerminal(ui, buildQuestion(ARGS), new AbortController().signal);

		const db = await dialog(0);
		expect(db.title).toBe("Storage\n\nWhich database? (1 of 3)\n\nBoth work.");
		expect(db.options).toEqual(["Postgres (recommended) — Scales later", "SQLite", "✎ Something else…"]);
		db.answer("SQLite");

		const extras = await dialog(1);
		expect(extras.options).toEqual(["[ ] Backups", "[ ] Metrics", "✓ Done"]);
		extras.answer("[ ] Metrics");
		const again = await dialog(2);
		expect(again.options).toEqual(["[ ] Backups", "[x] Metrics", "✓ Done (1 picked)"]);
		again.answer("✓ Done (1 picked)");

		const name = await dialog(3);
		expect(name.kind).toBe("input");
		name.answer("  shop ");
		expect(await pending).toEqual({ db: "sqlite", extras: ["Metrics"], name: "shop" });
	});

	test("a typed answer stands in for an option, and Escape there goes back to the options", async () => {
		const { ui, dialog } = fakeDialogs();
		const pending = askInTerminal(ui, buildQuestion({ questions: [ARGS.questions[0]!] }), new AbortController().signal);
		(await dialog(0)).answer("✎ Something else…");
		(await dialog(1)).answer(undefined);
		(await dialog(2)).answer("✎ Something else…");
		(await dialog(3)).answer("DuckDB");
		expect(await pending).toEqual({ db: "DuckDB" });
	});

	test("Escape closes the whole ask", async () => {
		const { ui, dialog } = fakeDialogs();
		const pending = askInTerminal(ui, buildQuestion(ARGS), new AbortController().signal);
		(await dialog(0)).answer(undefined);
		expect(await pending).toBeUndefined();
	});

	test("an abort dismisses the open dialog and rejects", async () => {
		const { ui, dialog } = fakeDialogs();
		const controller = new AbortController();
		const pending = askInTerminal(ui, buildQuestion(ARGS), controller.signal);
		await dialog(0);
		controller.abort(new Error("Answered on a paired device"));
		await expect(pending).rejects.toThrow("Answered on a paired device");
	});
});
