/** `/pager`'s UI on Oh My Pi. */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { isEscapePress, type PagerUI } from "../core/commands";

export function ompPagerUI(ctx: Pick<ExtensionContext, "ui"> & Partial<Pick<ExtensionContext, "isIdle">>): PagerUI {
	return {
		notify: (text, level) => ctx.ui.notify(text, level),
		// Rows, not a line array: OMP cuts line widgets at ten lines, which would cut the QR code.
		setPanel: (key, lines) => ctx.ui.setWidget(key, lines ? () => ({ render: () => lines }) : undefined, { placement: "aboveEditor" }),
		onEscape: handler =>
			ctx.ui.onTerminalInput(data => {
				if (!isEscapePress(data)) return undefined;
				handler();
				// While the agent works, Esc still stops it as well.
				return { consume: ctx.isIdle?.() ?? true };
			}),
	};
}
