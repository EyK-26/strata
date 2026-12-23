import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { EnvValidationError, validateEnv } from '@getstrata/core/config/envSchema';
import { apiPrefix } from '@getstrata/core/runtime/appKeyPrefix';

import { FRAMEWORK_FLAGS, frameworkEnvSchema } from '../../src/bootstrap/env';

/** A value each rule kind rejects. */
function invalidValue(rule: (typeof frameworkEnvSchema)[string]): string {
	if (rule.integer) {
		return '12O';
	}

	return rule.boolean ? 'yes' : 'not-a-valid-value';
}

test('every typed framework variable rejects a bad value by name, all in one error', () => {
	const names = Object.keys(frameworkEnvSchema);

	const environment = Object.fromEntries(
		names.map((name) => [name, invalidValue(frameworkEnvSchema[name] ?? {})]),
	);

	let failure: unknown;

	try {
		validateEnv(frameworkEnvSchema, environment);
	} catch (error) {
		failure = error;
	}

	expect(failure).toBeInstanceOf(EnvValidationError);
	expect(failure instanceof EnvValidationError && failure.issues.map(({ name }) => name)).toEqual(
		names,
	);
});

test('the framework schema holds only closed shapes, so reported values never carry secrets', () => {
	for (const [name, rule] of Object.entries(frameworkEnvSchema)) {
		const closed = rule.integer || rule.boolean || rule.oneOf !== undefined;

		expect({ name, closed: closed || rule.expected !== undefined }).toEqual({ name, closed: true });
		expect({ name, required: rule.required ?? false }).toEqual({ name, required: false });
	}

	for (const flag of FRAMEWORK_FLAGS) {
		expect(frameworkEnvSchema[flag]).toEqual({ boolean: true });
	}
});

test('an empty environment and the repository example both pass', async () => {
	expect(() => validateEnv(frameworkEnvSchema, {})).not.toThrow();

	const example = await readFile(join(import.meta.dir, '../../.env.example'), 'utf8');

	const assignments = Object.fromEntries(
		[...example.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map(([, name, value]) => [name, value]),
	);

	expect(Object.keys(assignments).length).toBeGreaterThan(10);
	expect(() => validateEnv(frameworkEnvSchema, assignments)).not.toThrow();
	// API routes and SDK operation names assume the default prefix.
	expect(assignments.API_PREFIX).toBe(apiPrefix({}));
});

test('the sampler ratio takes decimal forms from 0 to 1, without exponents', () => {
	for (const value of ['0', '0.', '0.25', '.5', '1', '1.', '1.000']) {
		expect(() => validateEnv(frameworkEnvSchema, { OTEL_TRACES_SAMPLER_ARG: value })).not.toThrow();
	}

	for (const value of ['1e-3', '-0.1', '1.01', '2', 'half']) {
		expect(() => validateEnv(frameworkEnvSchema, { OTEL_TRACES_SAMPLER_ARG: value })).toThrow(
			'OTEL_TRACES_SAMPLER_ARG: expected a ratio from 0 to 1',
		);
	}
});
