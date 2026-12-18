/**
 * The options of a core migration factory: absent, or an object whose known keys are booleans.
 * Anything else, such as a driver literal in the options position, fails when the migration
 * is declared, so a setting such as `rls` is never silently dropped.
 */
function migrationFactoryOptions<Key extends string>(
	factory: string,
	value: unknown,
	keys: readonly Key[],
): Readonly<Partial<Record<Key, boolean>>> {
	const rejected = new TypeError(
		`${factory}(name, options) takes an options object with boolean ${keys.map((key) => `"${key}"`).join(', ')}.`,
	);

	const options: Partial<Record<Key, boolean>> = {};

	if (value === undefined) {
		return Object.freeze(options);
	}

	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw rejected;
	}

	if (Object.keys(value).some((key) => !keys.some((known) => known === key))) {
		throw rejected;
	}

	for (const key of keys) {
		const setting: unknown = Reflect.get(value, key);

		if (typeof setting === 'boolean') {
			options[key] = setting;
		} else if (setting !== undefined) {
			throw rejected;
		}
	}

	return Object.freeze(options);
}

export { migrationFactoryOptions };
