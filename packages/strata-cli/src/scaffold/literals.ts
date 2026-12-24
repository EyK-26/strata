/**
 * Text from outside the program (catalog names and types, defaults) written into generated
 * TypeScript. Everything beyond printable ASCII is escaped: several characters end a line
 * comment or reorder how source reads.
 */
const escapeUnprintable = (text: string): string =>
	text.replace(/[^\x20-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * Text on its way to a terminal: nothing in it may move the cursor, restyle or reorder what is
 * read. Line breaks stay, a tab becomes a space, and every other control or bidirectional
 * formatting character is shown as its escape.
 */
const escapeTerminal = (text: string): string =>
	text
		.replaceAll('\t', '  ')
		.replace(
			/(?!\n)[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
			(unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
		);

/** A string literal. */
const tsString = (value: string): string => escapeUnprintable(JSON.stringify(value));

export { escapeTerminal, escapeUnprintable, tsString };
