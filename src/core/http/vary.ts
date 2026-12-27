/** Add each of `fields` to `Vary`, unless it names everything already. */
function addVary(headers: Headers, fields: readonly string[]): void {
	const current = headers.get('Vary');

	// Most answers name nothing yet, and every request passes here.
	const vary =
		current === null
			? []
			: current
					.toLowerCase()
					.split(',')
					.map((field) => field.trim());

	if (!vary.includes('*')) {
		for (const field of fields) {
			if (!vary.includes(field.toLowerCase())) {
				headers.append('Vary', field);
			}
		}
	}
}

export { addVary };
