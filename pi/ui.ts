/** `/pager`'s UI on Pi. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PagerUI } from "../core/commands";

export function piPagerUI(ctx: Pick<ExtensionContext, "ui" | "mode">): PagerUI {
	return {
		notify: (text, level) => ctx.ui.notify(text, level),
		setPanel: (key, lines) => {
			if (!lines) ctx.ui.setWidget(key, undefined);
			// In the terminal, a component: Pi cuts plain line widgets at ten lines, which would cut the QR code.
			// RPC clients get the lines themselves, since they ignore components.
			else if (ctx.mode === "tui") ctx.ui.setWidget(key, () => ({ render: () => lines, invalidate() {} }), { placement: "aboveEditor" });
			else ctx.ui.setWidget(key, [...lines], { placement: "aboveEditor" });
		},
	};
}
