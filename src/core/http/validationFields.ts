type FieldErrors = Record<string, string[]>;

function normalizeFieldErrors(details: unknown): FieldErrors {
	if (!details || typeof details !== 'object' || Array.isArray(details)) {
		return {};
	}

	const errors: FieldErrors = {};

	const entries: [string, unknown][] = Object.entries(details);

	for (const [field, messages] of entries) {
		if (Array.isArray(messages)) {
			errors[field] = messages.map(String);
			continue;
		}

		if (typeof messages === 'string') {
			errors[field] = [messages];
		}
	}

	return errors;
}

export type { FieldErrors };
export { normalizeFieldErrors };
