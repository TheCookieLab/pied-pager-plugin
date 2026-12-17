/** Fitting panel lines to the terminal: Pi stops the session when a rendered line is wider than it. */

/** Columns a character takes: wide for emoji and East Asian wide characters, none for joiners and marks. */
function charWidth(char: string): number {
	const code = char.codePointAt(0)!;
	if (code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f) || /\p{Mn}|\p{Me}/u.test(char)) return 0;
	// Emoji count as wide even where a terminal draws some narrow: wrapping a column early is harmless.
	if (/\p{Extended_Pictographic}/u.test(char) && code > 0xff) return 2;
	if ((code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x20000 && code <= 0x3fffd)) return 2;
	return 1;
}

export function textWidth(text: string): number {
	let width = 0;
	for (const char of text) width += charWidth(char);
	return width;
}

/** The longest start of `word` that fits in `width` columns, at least one character. */
function fittingStart(word: string, width: number): string {
	let head = "";
	for (const char of word) {
		if (head && textWidth(head + char) > width) break;
		head += char;
	}
	return head;
}

/**
 * Wrap each line to `width` columns at spaces, keeping every row: a wrapped line's later rows line up
 * under its first word. Lines that fit come back as they were.
 */
export function wrapLines(lines: readonly string[], width: number): string[] {
	if (!(width > 0)) return [...lines];
	const out: string[] = [];
	for (const line of lines) {
		if (textWidth(line) <= width) {
			out.push(line);
			continue;
		}
		const indent = /^\s*/.exec(line)![0];
		// An indent that leaves too little room isn't worth keeping.
		const hang = textWidth(indent) <= width / 2 ? indent : "";
		let row = hang;
		// Each word keeps the spaces after it, so a table's padding survives where it fits.
		for (const token of line.slice(indent.length).split(/(?<= )(?=[^ ])/)) {
			const word = token.trimEnd();
			if (textWidth(row + word) <= width) {
				row += token;
				continue;
			}
			if (row.trim()) {
				out.push(row.trimEnd());
				row = hang;
			}
			let rest = word;
			while (textWidth(row + rest) > width) {
				const head = fittingStart(rest, width - textWidth(row));
				out.push(row + head);
				row = hang;
				rest = rest.slice(head.length);
			}
			row += rest + token.slice(word.length);
		}
		if (row.trim()) out.push(row.trimEnd());
	}
	return out;
}
