type Messages = Readonly<Record<string, string>>;

type Variables = Readonly<Record<string, string | number>>;

/** One catalog per application. Select the locale per request without ambient state. */
export function createTranslator(catalogs: Readonly<Record<string, Messages>>, fallback: string) {
	const dictionaries = new Map(
		Object.entries(catalogs).map(
			([name, values]) => [name.toLowerCase(), new Map(Object.entries(values))] as const,
		),
	);

	const defaults = dictionaries.get(fallback.toLowerCase());

	if (!defaults) {
		throw new TypeError('Missing translation fallback locale.');
	}

	return (locale: string) => {
		const key = locale.toLowerCase();

		const primary = dictionaries.get(key);

		const language = dictionaries.get(key.split('-')[0] ?? '');

		return (name: string, variables: Variables = {}) => {
			const text = primary?.get(name) ?? language?.get(name) ?? defaults.get(name) ?? name;

			return text.replace(/:([a-zA-Z_]\w*)/g, (placeholder, k: string) =>
				Object.hasOwn(variables, k) ? String(variables[k]) : placeholder,
			);
		};
	};
}
