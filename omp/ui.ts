/** `/pager`'s UI on Oh My Pi. */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { PagerUI } from "../core/commands";

export function ompPagerUI(ctx: Pick<ExtensionContext, "ui">): PagerUI {
	return {
		notify: (text, level) => ctx.ui.notify(text, level),
		// Rows, not a line array: OMP cuts line widgets at ten lines, which would cut the QR code.
		setPanel: (key, lines) => ctx.ui.setWidget(key, lines ? () => ({ render: () => lines }) : undefined, { placement: "aboveEditor" }),
	};
}
