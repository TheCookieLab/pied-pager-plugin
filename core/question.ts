/**
 * What the core needs from a harness's question format. Each adapter turns its own `ask` arguments
 * (Oh My Pi's HTML form, Pi's question list, …) into one of these; everything past this point, from
 * the request book to the phone, only sees the wire {@link FormSchema}.
 */
import { createHash } from "node:crypto";
import { canonicalJson, type FormData, type FormSchema } from "./protocol";
import type { PairedDevice } from "./state";

export type AnswerCheck = { ok: true; data: FormData } | { ok: false; errors: Record<string, string> };

export interface Question {
	/** The form as devices show it. */
	schema: FormSchema;
	/** What the form submits untouched (prefills, preselections, hidden inputs). */
	defaults: FormData;
	/** sha256 of the normalized form; equal fingerprints mean the same question. */
	fingerprint: string;
	/**
	 * Check a device's answer the way the terminal dialog would have constrained it. Returns the data
	 * the harness's own dialog would have submitted. `device` sent it, for a request that needs a certain one.
	 */
	check(raw: unknown, device?: PairedDevice): AnswerCheck;
}

/** The fingerprint of a schema plus whatever else makes two questions differ (hidden inputs, …). */
export function fingerprintOf(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
