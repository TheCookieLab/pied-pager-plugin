/**
 * The terminal side of Pi's `ask`: one Pi dialog per question, in order. Escape on any of them closes
 * the whole ask. Aborting the signal (a device answered) dismisses whichever dialog is open.
 */
import type { FormData } from "../core/protocol";
import type { PiField, PiQuestion } from "./questions";

/** The two Pi dialogs this needs; `ctx.ui` has both. */
export interface DialogUI {
	select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
	input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
}

const OTHER = "✎ Something else…";
const DONE = "✓ Done";

function heading(question: PiQuestion, field: PiField, index: number, note?: string): string {
	const count = question.fields.length > 1 ? ` (${index + 1} of ${question.fields.length})` : "";
	const lines = [];
	if (question.title && index === 0) lines.push(question.title, "");
	lines.push(`${field.question}${count}`);
	if (field.context) lines.push("", field.context);
	if (note && index === 0) lines.push("", note);
	return lines.join("\n");
}

/** Option rows as shown, unique so a pick maps back to one option. */
function rows(field: PiField): string[] {
	const seen = new Map<string, number>();
	return field.options!.map(option => {
		let row = option.label;
		if (field.recommended.includes(option.value)) row += " (recommended)";
		if (option.description) row += ` — ${option.description}`;
		const times = (seen.get(row) ?? 0) + 1;
		seen.set(row, times);
		return times > 1 ? `${row} (${times})` : row;
	});
}

function stopIfAborted(signal: AbortSignal): void {
	if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Dialog closed");
}

/**
 * Ask every question in the terminal. Undefined when the user closed the dialog. `note` goes under the
 * first question, e.g. that paired devices can answer it too.
 */
export async function askInTerminal(ui: DialogUI, question: PiQuestion, signal: AbortSignal, note?: string): Promise<FormData | undefined> {
	const data: FormData = {};
	for (const [index, field] of question.fields.entries()) {
		const title = heading(question, field, index, note);
		const answer = field.options
			? field.multi
				? await pickSeveral(ui, field, title, signal)
				: await pickOne(ui, field, title, signal)
			: await type(ui, title, field.placeholder, signal);
		stopIfAborted(signal);
		if (answer === undefined) return undefined;
		data[field.id] = answer;
	}
	return data;
}

async function type(ui: DialogUI, title: string, placeholder: string, signal: AbortSignal): Promise<string | undefined> {
	for (;;) {
		const text = await ui.input(title, placeholder || undefined, { signal });
		if (text === undefined || signal.aborted) return undefined;
		if (text.trim()) return text.trim();
	}
}

async function pickOne(ui: DialogUI, field: PiField, title: string, signal: AbortSignal): Promise<string | undefined> {
	const shown = rows(field);
	for (;;) {
		const choice = await ui.select(title, field.other ? [...shown, OTHER] : shown, { signal });
		if (choice === undefined || signal.aborted) return undefined;
		if (choice !== OTHER) return field.options![shown.indexOf(choice)]?.value;
		const typed = await type(ui, `${field.question}\n\nType your answer:`, "", signal);
		// Escape on the typed answer goes back to the options.
		if (typed !== undefined) return typed;
		if (signal.aborted) return undefined;
	}
}

async function pickSeveral(ui: DialogUI, field: PiField, title: string, signal: AbortSignal): Promise<string[] | undefined> {
	const shown = rows(field);
	// Nothing is preselected: a recommendation is a hint, not the user's pick.
	const picked = new Set<string>();
	let extra: string | undefined;
	const answer = () => [...field.options!.map(option => option.value).filter(value => picked.has(value)), ...(extra ? [extra] : [])];
	for (;;) {
		const entries = shown.map((row, index) => `${picked.has(field.options![index]!.value) ? "[x]" : "[ ]"} ${row}`);
		if (field.other) entries.push(extra ? `[x] ${extra}` : `[ ] ${OTHER}`);
		const count = answer().length;
		const done = count > 0 ? `${DONE} (${count} picked)` : DONE;
		entries.push(done);
		const choice = await ui.select(`${title}\n\nPick as many as you like, then Done.`, entries, { signal });
		if (choice === undefined || signal.aborted) return undefined;
		if (choice === done) return answer();
		const index = entries.indexOf(choice);
		if (index < shown.length) {
			const value = field.options![index]!.value;
			if (picked.has(value)) picked.delete(value);
			else picked.add(value);
		} else if (extra) extra = undefined;
		else {
			const typed = await type(ui, `${field.question}\n\nType your answer:`, "", signal);
			if (signal.aborted) return undefined;
			extra = typed;
		}
	}
}
