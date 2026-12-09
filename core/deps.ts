/**
 * Pied Pager's npm dependencies load on first use, so a plugin folder where `bun install` never ran
 * still loads, and says how to fix itself instead of failing with "Cannot find package".
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** The plugin folder: where `bun install` has to run. */
export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** What to tell the user when a package is missing. */
export function missingDependencyMessage(pkg: string): string {
	return [
		`📦 Pied Pager is missing a piece (the "${pkg}" package): its dependencies were never installed.`,
		"One command fixes it:",
		"",
		`  ${path.join(PLUGIN_DIR, "setup.sh")}`,
		"",
		`(or run \`bun install\` in ${PLUGIN_DIR}), then restart your agent.`,
	].join("\n");
}

function isMissing(error: unknown): boolean {
	const code = (error as { code?: string } | undefined)?.code;
	const text = error instanceof Error ? error.message : String(error);
	return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find (package|module)/i.test(text);
}

/** A package Pied Pager needs isn't installed. Retrying can't help; installing does. */
export class MissingDependencyError extends Error {
	constructor(readonly pkg: string) {
		super(missingDependencyMessage(pkg));
		this.name = "MissingDependencyError";
	}
}

/** `import(pkg)`, with a message that says how to fix a missing install. */
export async function loadDependency<T>(pkg: string, load: () => Promise<T>): Promise<T> {
	try {
		return await load();
	} catch (error) {
		throw isMissing(error) ? new MissingDependencyError(pkg) : error;
	}
}
