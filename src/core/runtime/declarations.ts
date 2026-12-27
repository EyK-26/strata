import type { ApplicationConfig, ApplicationConfigValue } from '../contracts/application';

/** The shapes every declaration of an application is checked against. */
export function declarationName(value: unknown): asserts value is string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new TypeError('Provider and resource names must be nonempty strings.');
	}
}

/** The only non-array object member of the plain-data union is the config record itself. */
export function isConfigRecord(value: ApplicationConfigValue): value is ApplicationConfig {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}
