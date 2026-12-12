/** Questions every Pi test asks. */
export const ARGS = {
	title: "Storage",
	questions: [
		{
			id: "db",
			question: "Which database?",
			context: "Both work.",
			options: [
				{ label: "Postgres", value: "postgres", description: "Scales later" },
				{ label: "SQLite", value: "sqlite" },
			],
			recommended: "postgres",
		},
		{ id: "extras", question: "Anything else?", options: [{ label: "Backups" }, { label: "Metrics" }], multi: true, other: false },
		{ id: "name", question: "Name the database", placeholder: "app_db" },
	],
};

/** A scripted stand-in for Pi's `ctx.ui` dialogs. Each dialog waits for the test to answer it. */
export interface OpenDialog {
	kind: "select" | "input";
	title: string;
	options?: string[];
	signal?: AbortSignal;
	answer(value: string | undefined): void;
}

export function fakeDialogs() {
	const opened: OpenDialog[] = [];
	const notes: string[] = [];
	const waiters: (() => void)[] = [];
	const open = (dialog: Omit<OpenDialog, "answer">) =>
		new Promise<string | undefined>(resolve => {
			const entry = { ...dialog, answer: resolve };
			// Pi dismisses a dialog with undefined when its signal aborts.
			dialog.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
			opened.push(entry);
			for (const wake of waiters.splice(0)) wake();
		});
	const ui = {
		select: (title: string, options: string[], opts?: { signal?: AbortSignal }) => open({ kind: "select", title, options, signal: opts?.signal }),
		input: (title: string, _placeholder?: string, opts?: { signal?: AbortSignal }) => open({ kind: "input", title, signal: opts?.signal }),
		notify: (text: string) => notes.push(text),
		setStatus() {},
		setWidget() {},
	};
	/** The `n`th dialog (0-based), once it opened. */
	const dialog = async (n: number): Promise<OpenDialog> => {
		while (opened.length <= n) await new Promise<void>(resolve => waiters.push(resolve));
		return opened[n]!;
	};
	return { ui, opened, notes, dialog };
}
