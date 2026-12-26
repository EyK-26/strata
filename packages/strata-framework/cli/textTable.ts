/** The aligned columns the inspection commands print for people; `--json` is for programs. */
import { escapeUnprintable } from './scaffold/literals.ts';

/** `rows` under `headers`, indented, each column as wide as its longest value. */
function textTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
	// Catalog and source text must not move the cursor or reorder the line.
	const cells = [headers, ...rows].map((row) => row.map(escapeUnprintable));

	const widths = headers.map((_, column) =>
		Math.max(...cells.map((row) => row[column]?.length ?? 0)),
	);

	return cells
		.map((row) =>
			`  ${row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ')}`.trimEnd(),
		)
		.join('\n');
}

export { textTable };
