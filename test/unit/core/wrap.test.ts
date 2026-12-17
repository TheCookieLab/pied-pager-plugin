import { expect, test } from "bun:test";
import { pagerUsage } from "../../../core/commands";
import { textWidth, wrapLines } from "../../../core/wrap";
import { piPagerUI } from "../../../pi/ui";

test("wraps every row to the width, at spaces, under the first word", () => {
	const lines = ["📟 Pied Pager 0.5.0: answer your questions", "  /pager pair [cancel]   Show a QR code to pair", "x".repeat(25), "fits"];
	const wrapped = wrapLines(lines, 20);
	expect(wrapped.every(line => textWidth(line) <= 20)).toBe(true);
	expect(wrapped).toEqual([
		"📟 Pied Pager 0.5.0:",
		"answer your",
		"questions",
		"  /pager pair",
		"  [cancel]   Show a",
		"  QR code to pair",
		"x".repeat(20),
		"xxxxx",
		"fits",
	]);
	expect(wrapLines(lines, 200)).toEqual(lines);
});

test("Pi's panel never draws a row wider than the terminal", () => {
	let render: ((width: number) => string[]) | undefined;
	const ui = piPagerUI({ mode: "tui", ui: { setWidget: (_key: string, content: () => { render(width: number): string[] }) => (render = content().render) } } as never);
	ui.setPanel("k", pagerUsage("0.5.0").split("\n"));
	for (const width of [30, 60, 80]) expect(render!(width).every(line => textWidth(line) <= width)).toBe(true);
});
