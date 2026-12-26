/** Edits (insert, delete, replace) that turn `a` into `b`. */
function distance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);

	for (let row = 1; row <= a.length; row++) {
		const current = [row];

		for (let column = 1; column <= b.length; column++) {
			current[column] = Math.min(
				(previous[column] ?? 0) + 1,
				(current[column - 1] ?? 0) + 1,
				(previous[column - 1] ?? 0) + (a[row - 1] === b[column - 1] ? 0 : 1),
			);
		}

		previous = current;
	}

	return previous[b.length] ?? 0;
}

/** The candidates nearest to a mistyped `name`, at most three; none when nothing is close. */
function closest(name: string, candidates: readonly string[]): string[] {
	const limit = Math.max(2, Math.floor(name.length / 4));

	const ranked = candidates
		.map((candidate) => ({ candidate, edits: distance(name, candidate) }))
		.filter(({ candidate, edits }) => edits <= limit && edits < candidate.length)
		.sort((a, b) => a.edits - b.edits || a.candidate.localeCompare(b.candidate));

	return ranked
		.filter(({ edits }) => edits === ranked[0]?.edits)
		.slice(0, 3)
		.map(({ candidate }) => candidate);
}

export { closest };
