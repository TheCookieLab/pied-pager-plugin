/** `/pager`'s UI on Oh My Pi. */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { isEscapePress, type PagerUI } from "../core/commands";
import { wrapLines } from "../core/wrap";

export function ompPagerUI(ctx: Pick<ExtensionContext, "ui" | "mode"> & Partial<Pick<ExtensionContext, "isIdle">>): PagerUI {
	return {
		notify: (text, level) => ctx.ui.notify(text, level),
		setPanel: (key, lines) => {
			if (!lines) ctx.ui.setWidget(key, undefined);
			// In the terminal, rows: OMP cuts line widgets at ten lines, which would cut the QR code. Wrapped to the width,
			// as a row wider than the terminal breaks the screen.
			// RPC clients get the lines themselves, since they ignore factories.
			else if (ctx.mode === "tui") ctx.ui.setWidget(key, () => ({ render: width => wrapLines(lines, width) }), { placement: "aboveEditor" });
			else ctx.ui.setWidget(key, [...lines], { placement: "aboveEditor" });
		},
		confirm: (title, message) => ctx.ui.confirm(title, message),
		// Only the terminal has keys.
		onEscape:
			ctx.mode === "tui"
				? handler =>
						ctx.ui.onTerminalInput(data => {
							if (!isEscapePress(data)) return undefined;
							handler();
							// While the agent works, Esc still stops it as well.
							return { consume: ctx.isIdle?.() ?? true };
						})
				: undefined,
	};
}
