import { expect, test } from "bun:test";
import { loadDependency, PLUGIN_DIR } from "../../../core/deps";

test("a missing package says how to install it, instead of 'Cannot find package'", async () => {
	const missing = loadDependency("not-a-real-package", () => import("not-a-real-package" as string));
	await expect(missing).rejects.toThrow("setup.sh");
	await expect(missing).rejects.toThrow(`bun install\` in ${PLUGIN_DIR}`);
	// Other failures pass through untouched.
	await expect(loadDependency("x", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
	expect(await loadDependency("uqr", () => import("uqr"))).toHaveProperty("renderUnicodeCompact");
});
