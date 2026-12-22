/**
 * An agent's own approval prompt, as devices see it. An adapter hands over the prompt's text and choices
 * exactly as its terminal shows them; nothing here decides what needs approval, adds a choice or rewords
 * one. The request book then treats it like any question: first answer wins.
 */
import { PERMISSION_MAX_LINE_CHARS, PERMISSION_MAX_LINES, type PermissionChoice, type PermissionPrompt } from "./protocol";
import { type AnswerCheck, fingerprintOf, type Question } from "./question";

/** What an adapter reads off the agent's prompt. */
export interface PermissionSource {
	/** The tool's name, as the agent shows it. */
	tool: string;
	/** The whole prompt as the terminal shows it: its heading on the first line, then the details. */
	text: string;
	/** Why the agent asks, when it says so apart from the text. */
	reason?: string;
	/** The terminal prompt's choices. */
	choices: PermissionChoice[];
}

/** Escape sequences and control characters have no business on a phone; a tab becomes spaces. */
function plainLine(line: string): string {
	return (
		line
			// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
			.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
			.replace(/\t/g, "  ")
			// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
			.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
			.trimEnd()
	);
}

/** The prompt for the wire: the heading, the detail lines cut to what a small screen can carry, the choices. */
export function permissionPrompt(source: PermissionSource): PermissionPrompt {
	const all = source.text.split(/\r\n?|\n/).map(plainLine);
	const title = all.find(line => line.trim() !== "") ?? `Allow tool: ${source.tool}`;
	const reason = source.reason?.trim() || undefined;
	// The agent's heading repeats the reason; it travels once, in its own field.
	const reasonLine = reason === undefined ? undefined : `Reason: ${plainLine(reason)}`;
	let details = all.slice(all.indexOf(title) + 1);
	const repeated = reasonLine === undefined ? -1 : details.indexOf(reasonLine);
	if (repeated >= 0) details = [...details.slice(0, repeated), ...details.slice(repeated + 1)];
	while (details.length > 0 && details[0]!.trim() === "") details.shift();
	while (details.length > 0 && details[details.length - 1]!.trim() === "") details.pop();

	let truncated = details.length > PERMISSION_MAX_LINES;
	const lines = details.slice(0, PERMISSION_MAX_LINES).map(line => {
		if (line.length <= PERMISSION_MAX_LINE_CHARS) return line;
		truncated = true;
		return `${line.slice(0, PERMISSION_MAX_LINE_CHARS - 1)}…`;
	});
	return {
		tool: source.tool,
		title,
		lines,
		truncated,
		...(reason === undefined ? {} : { reason: plainLine(reason) }),
		choices: source.choices.map(choice => ({ ...choice, label: plainLine(choice.label) })),
	};
}

/** The id a device's answer names, or why the answer doesn't name one. */
function checkChoice(prompt: PermissionPrompt, raw: unknown): AnswerCheck {
	const choice = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>).choice : undefined;
	if (typeof choice !== "string" || !prompt.choices.some(known => known.id === choice)) {
		return { ok: false, errors: { choice: "That isn't one of the prompt's choices" } };
	}
	return { ok: true, data: { choice } };
}

/** A permission prompt in the shape the request book keeps: no form, and an answer that names one choice. */
export function permissionQuestion(prompt: PermissionPrompt): Question {
	return {
		schema: { context: [], fields: [], cards: [] },
		defaults: {},
		fingerprint: fingerprintOf(prompt),
		check: raw => checkChoice(prompt, raw),
	};
}
