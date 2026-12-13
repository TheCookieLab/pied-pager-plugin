import { expect, test } from "bun:test";
import { isCheckout, loadDependency, missingDependencyMessage, PLUGIN_DIR } from "../../../core/deps";

test("a missing package says how to install it, instead of 'Cannot find package'", async () => {
	const missing = loadDependency("not-a-real-package", () => import("not-a-real-package" as string));
	// Tests run from the checkout, which has setup.sh.
	expect(isCheckout()).toBe(true);
	await expect(missing).rejects.toThrow("setup.sh");
	await expect(missing).rejects.toThrow(`bun install\` in ${PLUGIN_DIR}`);
	// Other failures pass through untouched.
	await expect(loadDependency("x", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
	expect(await loadDependency("uqr", () => import("uqr"))).toHaveProperty("renderUnicodeCompact");
});

test("an npm install, which has no setup.sh, is told to reinstall through its agent", () => {
	expect(isCheckout("/nowhere")).toBe(false);
	const text = missingDependencyMessage("ws", false);
	expect(text).toContain('the "ws" package');
	expect(text).toContain("omp plugin install pied-pager");
	expect(text).toContain("pi install npm:pied-pager");
	expect(text).not.toContain("setup.sh");
});
