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

/** A listing: a table for people, or every row as JSON for programs. */
function printListing<Row>(
	rows: readonly Row[],
	listing: {
		readonly json: boolean;
		readonly headers: readonly string[];
		readonly cells: (row: Row) => readonly string[];
		readonly empty: string;
		readonly print?: (text: string) => void;
	},
): void {
	const { json, headers, cells, empty, print = (text) => console.log(text) } = listing;

	if (json) {
		print(JSON.stringify(rows, null, 2));
	} else {
		print(rows.length ? textTable(headers, rows.map(cells)) : empty);
	}
}

export { printListing, textTable };
