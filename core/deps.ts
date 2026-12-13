/**
 * Pied Pager's npm dependencies load on first use, so a plugin folder where `bun install` never ran
 * still loads, and says how to fix itself instead of failing with "Cannot find package".
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** The plugin folder: where `bun install` has to run. */
export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * A git checkout ships `setup.sh`; the npm package doesn't, because its harness installs the
 * dependencies itself. Which one this is decides the fix to suggest.
 */
export function isCheckout(dir: string = PLUGIN_DIR): boolean {
	return fs.existsSync(path.join(dir, "setup.sh"));
}

/** What to tell the user when a package is missing. */
export function missingDependencyMessage(pkg: string, checkout: boolean = isCheckout()): string {
	const head = `📦 Pied Pager is missing a piece (the "${pkg}" package): its dependencies were never installed.`;
	if (!checkout) {
		return [
			head,
			"Installing it again through your agent fixes it:",
			"",
			"  omp plugin install pied-pager     # Oh My Pi",
			"  pi install npm:pied-pager         # Pi",
			"",
			`(or run \`npm install --omit=dev\` in ${PLUGIN_DIR}), then restart your agent.`,
		].join("\n");
	}
	return [
		head,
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
