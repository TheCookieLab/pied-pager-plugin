import { describe, expect, test } from "bun:test";
import { openPreview, PREVIEW_KEY, PREVIEW_SEALED_LENGTH, sealPreview } from "../../../core/preview";
import { PREVIEW_VECTOR } from "../../push-fixtures";

const KEY = Buffer.alloc(32, 7).toString("base64");
const CONTEXT = { hostId: "host", kind: "question", id: "0190f2c4-0000-7000-8000-000000000001" } as const;
const ALERT = { title: "🙋 pied-pager has a question", subtitle: "On Studio Mac", body: "Which database should the new service use?" };

describe("banner previews", () => {
	test("what is sealed opens again with the same key, on the same banner", () => {
		const sealed = sealPreview(ALERT, KEY, CONTEXT)!;
		expect(sealed).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(openPreview(sealed, KEY, CONTEXT)).toEqual(ALERT);
		expect(openPreview(sealPreview({ title: "t", body: "b" }, KEY, CONTEXT)!, KEY, CONTEXT)).toEqual({ title: "t", body: "b" });
	});

	test("the sealed text shows none of the words, and differs every time", () => {
		const sealed = sealPreview(ALERT, KEY, CONTEXT)!;
		const bytes = Buffer.from(sealed, "base64url").toString("latin1");
		for (const word of ["pied-pager", "Studio Mac", "database", "question"]) expect(bytes).not.toContain(word);
		expect(sealPreview(ALERT, KEY, CONTEXT)).not.toBe(sealed);
	});

	test("every preview is the same length, whatever it says", () => {
		const short = sealPreview({ title: "a", body: "b" }, KEY, CONTEXT)!;
		const long = sealPreview({ title: "🙋".repeat(40), subtitle: "ü".repeat(80), body: "数据库🙂".repeat(500) }, KEY, CONTEXT)!;
		expect(short).toHaveLength(PREVIEW_SEALED_LENGTH);
		expect(long).toHaveLength(PREVIEW_SEALED_LENGTH);
		expect(PREVIEW_SEALED_LENGTH).toBe(1403);
	});

	test("a body too long for the fixed size loses its end, never its title", () => {
		const opened = openPreview(sealPreview({ ...ALERT, body: "数据库🙂".repeat(500) }, KEY, CONTEXT)!, KEY, CONTEXT)!;
		expect(opened.title).toBe(ALERT.title);
		expect(opened.subtitle).toBe(ALERT.subtitle);
		expect(opened.body.endsWith("…")).toBe(true);
		expect(opened.body.startsWith("数据库🙂数据库🙂")).toBe(true);
		// Words that can't fit even with an empty body are not sealed at all.
		expect(sealPreview({ title: "x".repeat(2000), body: "b" }, KEY, CONTEXT)).toBeUndefined();
	});

	test("it opens only with the right key, on the right banner, untouched", () => {
		const sealed = sealPreview(ALERT, KEY, CONTEXT)!;
		expect(openPreview(sealed, Buffer.alloc(32, 8).toString("base64"), CONTEXT)).toBeUndefined();
		expect(openPreview(sealed, KEY, { ...CONTEXT, id: "0190f2c4-0000-7000-8000-000000000002" })).toBeUndefined();
		expect(openPreview(sealed, KEY, { ...CONTEXT, hostId: "other" })).toBeUndefined();
		expect(openPreview(sealed, KEY, { ...CONTEXT, kind: "finished" })).toBeUndefined();
		const bytes = Buffer.from(sealed, "base64url");
		bytes[40] = bytes[40]! ^ 1;
		expect(openPreview(bytes.toString("base64url"), KEY, CONTEXT)).toBeUndefined();
		expect(openPreview("", KEY, CONTEXT)).toBeUndefined();
	});

	test("a key must be base64 of exactly 32 bytes", () => {
		expect(PREVIEW_KEY.test(KEY)).toBe(true);
		for (const bad of ["", "short", Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64"), Buffer.alloc(32).toString("base64url")]) {
			expect(PREVIEW_KEY.test(bad)).toBe(false);
			expect(sealPreview(ALERT, bad, CONTEXT)).toBeUndefined();
		}
	});

	// The app's tests open this same vector (PiedPagerTests/BannerPreviewTests.swift), so the two sides agree.
	test("the vector the app's tests share", () => {
		const { key, nonce, alert, context, sealed } = PREVIEW_VECTOR;
		expect(sealPreview(alert, key, context, Buffer.from(nonce, "hex"))).toBe(sealed);
		expect(openPreview(sealed, key, context)).toEqual(alert);
	});
});
