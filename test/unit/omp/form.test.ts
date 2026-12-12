import { describe, expect, test } from "bun:test";
import { answerResult, checkAnswer, parseAsk, readAskHtml } from "../../../omp/form";
import { FORM } from "../../helpers";

describe("form", () => {
	test("reads html from params", () => {
		expect(readAskHtml({ html: FORM })).toBe(FORM);
		expect(readAskHtml(FORM)).toBe(FORM);
		expect(readAskHtml({})).toBeUndefined();
	});

	test("parses fields, defaults and a stable fingerprint", () => {
		const parsed = parseAsk(FORM)!;
		expect(parsed.schema.fields.map(field => field.name)).toEqual(["db", "notes"]);
		const db = parsed.schema.fields[0]!;
		expect(db.kind).toBe("choice");
		if (db.kind === "choice") {
			expect(db.options.map(option => option.value)).toEqual(["postgres", "sqlite"]);
			expect(db.select).toBe(false);
		}
		expect(parsed.defaults.db).toBe("postgres");
		expect(parseAsk(FORM)!.fingerprint).toBe(parsed.fingerprint);
		expect(parseAsk(FORM.replace("SQLite", "MySQL"))!.fingerprint).not.toBe(parsed.fingerprint);
	});

	test("forms without named controls are not published", () => {
		expect(parseAsk("<form><p>Hello</p></form>")).toBeUndefined();
	});

	test("checks answers", () => {
		const parsed = parseAsk(FORM)!;
		expect(checkAnswer(parsed, { db: "sqlite", notes: "fast" })).toEqual({ ok: true, data: { db: "sqlite", notes: "fast" } });
		// Radio groups get OMP's "Other" answer, so free text is allowed there; a select offers only its options.
		expect(checkAnswer(parsed, { db: " oracle " })).toEqual({ ok: true, data: { db: "oracle", notes: "" } });
		const select = parseAsk('<form><select name="size"><option>S</option><option>L</option></select></form>')!;
		const size = select.schema.fields[0]!;
		// The first option of a select is checked without the form recommending it, so devices are told it is a select.
		expect(size.kind === "choice" && size.select && size.options[0]!.checked).toBe(true);
		expect(checkAnswer(select, { size: "L" }).ok).toBe(true);
		expect(checkAnswer(select, { size: "XL" }).ok).toBe(false);
		expect(checkAnswer(parsed, { db: ["sqlite"] }).ok).toBe(false);
		expect(checkAnswer(parsed, { extra: 1 }).ok).toBe(false);
		expect(checkAnswer(parsed, []).ok).toBe(false);
	});

	test("required fields are enforced", () => {
		const parsed = parseAsk('<form><input type="text" name="name" required></form>')!;
		const result = checkAnswer(parsed, { name: "" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.errors.name).toBeTruthy();
	});

	test("hidden inputs always submit the form's value", () => {
		const parsed = parseAsk('<form><input type="hidden" name="id" value="7"><input name="x"></form>')!;
		expect(checkAnswer(parsed, { x: "y", id: "8" })).toEqual({ ok: true, data: { id: "7", x: "y" } });
	});

	test("result reads like OMP's own", () => {
		const parsed = parseAsk(FORM)!;
		const result = answerResult(parsed, { db: "sqlite" }, "Watch");
		expect(result.content[0]!.text.startsWith("User answers:\n")).toBe(true);
		expect(result.details.piedPager).toEqual({ deviceName: "Watch" });
		expect(result.details.answers.length).toBeGreaterThan(0);
	});
});
