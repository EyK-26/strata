import { describe, expect, test } from 'bun:test';

import {
	composeEnvSchemas,
	defineEnvSchema,
	displayableValue,
	EnvValidationError,
	resolveEnv,
	validateEnv,
} from '@getstrata/core/config/envSchema';
import { FRONTEND_MODE_PATTERN } from '@getstrata/core/runtime/frontendMode';

describe('validateEnv', () => {
	test('requires the caller to supply environment values', () => {
		const schema = defineEnvSchema({ PATH: { default: 'schema-default' } });

		expect(validateEnv(schema).PATH).toBe('schema-default');
		expect(resolveEnv(schema).PATH).toBe('schema-default');
		expect(resolveEnv(schema, { PATH: 'caller-path' }).PATH).toBe('caller-path');
	});

	test('accepts a valid environment map', () => {
		expect(() =>
			validateEnv(
				defineEnvSchema({
					DATABASE_URL: { required: true, pattern: /^postgres/ },
					PORT: { integer: true, minimum: 1, default: '3000' },
				}),
				{
					DATABASE_URL: 'postgresql://postgres:postgres@localhost/strata',
					PORT: '3000',
				},
			),
		).not.toThrow();
	});

	test('throws when a required variable is missing', () => {
		expect(() =>
			validateEnv(
				defineEnvSchema({
					DATABASE_URL: { required: true },
				}),
				{},
			),
		).toThrow('Invalid environment:\n  DATABASE_URL: expected a value (required)');
	});

	test('throws when an integer variable is invalid', () => {
		expect(() =>
			validateEnv(
				defineEnvSchema({
					PORT: { integer: true, minimum: 1 },
				}),
				{ PORT: 'abc' },
			),
		).toThrow('Invalid environment:\n  PORT="abc": expected an integer >= 1');
	});

	test('applies defaults for optional variables', () => {
		const resolved = validateEnv(
			defineEnvSchema({
				CACHE_TTL_MS: { integer: true, minimum: 0, default: '3600000' },
			}),
			{},
		);

		expect(resolved.CACHE_TTL_MS).toBe('3600000');
	});

	test('accepts react FRONTEND_MODE from the framework pattern', () => {
		expect(() =>
			validateEnv(
				defineEnvSchema({
					FRONTEND_MODE: { default: 'api', pattern: FRONTEND_MODE_PATTERN },
				}),
				{ FRONTEND_MODE: 'react' },
			),
		).not.toThrow();
		expect(() =>
			validateEnv(
				defineEnvSchema({
					FRONTEND_MODE: { default: 'api', pattern: FRONTEND_MODE_PATTERN },
				}),
				{ FRONTEND_MODE: 'htmx' },
			),
		).toThrow('FRONTEND_MODE: expected a value matching /^(api|react)$/');
	});
});

describe('complete integer environment values', () => {
	test.each(['12junk', '1.5', '1e3', '0x10', '1_000', '1 2', '+', '--1', 'Infinity', 'NaN'])(
		'rejects a non-decimal-integer value: %s',
		(value) => {
			// A space inside the value is not stray padding, so that value is not repeated.
			expect(() => validateEnv({ COUNT: { integer: true } }, { COUNT: value })).toThrow(
				value === '1 2'
					? 'COUNT: expected an integer'
					: `COUNT=${JSON.stringify(value)}: expected an integer`,
			);
		},
	);

	test.each(['12', '+12', '-12', '0012', '-0'])(
		'preserves a complete signed integer string: %s',
		(value) => {
			expect(validateEnv({ COUNT: { integer: true } }, { COUNT: value })).toEqual({ COUNT: value });
		},
	);

	test('compares every shape exactly, so surrounding whitespace is an error for each alike', () => {
		const schema = {
			COUNT: { integer: true },
			FLAG: { boolean: true },
			MODE: { oneOf: ['a', 'b'] },
			CODE: { pattern: /^[a-z]+$/ },
		};

		expect(() =>
			validateEnv(schema, { COUNT: ' +0012 \n', FLAG: ' true', MODE: 'b\t', CODE: ' abc ' }),
		).toThrow(
			[
				'Invalid environment:',
				'  COUNT=" +0012 \\n": expected an integer',
				'  FLAG=" true": expected true or false',
				'  MODE="b\\t": expected one of a, b',
				'  CODE: expected a value matching /^[a-z]+$/',
			].join('\n'),
		);
	});

	test('checks minimum after complete integer validation', () => {
		expect(validateEnv({ COUNT: { integer: true, minimum: -2 } }, { COUNT: '-2' })).toEqual({
			COUNT: '-2',
		});
		for (const value of ['-3', '-2junk', '-1.5']) {
			expect(() =>
				validateEnv({ COUNT: { integer: true, minimum: -2 } }, { COUNT: value }),
			).toThrow(`COUNT=${JSON.stringify(value)}: expected an integer >= -2`);
		}
	});

	test('validates default integers and preserves default selection for blank input', () => {
		const schema = { COUNT: { integer: true, minimum: 0, default: '0012' } };

		expect(validateEnv(schema, {})).toEqual({ COUNT: '0012' });
		expect(validateEnv(schema, { COUNT: ' \n' })).toEqual({ COUNT: '0012' });
		// A default that breaks its own rule is the rule's mistake, not the environment's.
		expect(() => validateEnv({ COUNT: { integer: true, default: '12junk' } }, {})).toThrow(
			new TypeError('Environment rule for "COUNT" has a default that breaks the rule.'),
		);
		expect(() =>
			validateEnv({ COUNT: { integer: true, minimum: 1, default: '0' } }, { COUNT: '5' }),
		).toThrow(new TypeError('Environment rule for "COUNT" has a default that breaks the rule.'));
		expect(() => validateEnv({ URL: { required: true, default: 'x' } }, { URL: 'y' })).toThrow(
			new TypeError('Environment rule for "URL" cannot be both required and defaulted.'),
		);
	});

	test('reports an upper-bound-only integer range', () => {
		expect(validateEnv({ WORKERS: { integer: true, maximum: 8 } }, { WORKERS: '8' })).toEqual({
			WORKERS: '8',
		});
		for (const value of ['9', '8.5']) {
			expect(() =>
				validateEnv({ WORKERS: { integer: true, maximum: 8 } }, { WORKERS: value }),
			).toThrow(`WORKERS=${JSON.stringify(value)}: expected an integer <= 8`);
		}
	});

	test('rejects non-string values from untyped environment maps and defaults', () => {
		expect(() => validateEnv({ PORT: {} }, { PORT: 3000 as never })).toThrow(
			new TypeError('Environment variable "PORT" must be a string.'),
		);
		expect(() => validateEnv({ PORT: { default: 3000 as never } }, {})).toThrow(
			new TypeError('Environment variable "PORT" must resolve to a string.'),
		);
		expect(() => validateEnv({ PORT: { default: 3000 as never } }, { PORT: ' ' })).toThrow(
			new TypeError('Environment variable "PORT" must resolve to a string.'),
		);
	});
});

describe('resolveEnv typed snapshot', () => {
	test('resolves integer defaults and optional blanks once', () => {
		const env = { PORT: '42', EXPIRY: ' ' };

		const resolved = resolveEnv(
			{ PORT: { integer: true, default: '3000' }, EXPIRY: { integer: true, minimum: 1 } },
			env,
		);

		env.PORT = '99';
		expect(resolved.PORT).toBe(42);
		expect(resolved.EXPIRY).toBeUndefined();
		expect(Object.isFrozen(resolved)).toBe(true);
	});
	test.each(['12junk', '1.5', '9007199254740992'])(
		'rejects malformed or unsafe integers: %s',
		(value) => {
			expect(() => resolveEnv({ TTL: { integer: true, minimum: 1 } }, { TTL: value })).toThrow();
		},
	);
});

describe('one error for every invalid variable', () => {
	const schema = defineEnvSchema({
		DATABASE_URL: { required: true },
		QUEUE_DRIVER: { oneOf: ['sync', 'redis'], default: 'sync' },
		PORT: { integer: true, minimum: 1, maximum: 65535, default: '3000' },
		AUTH_DEV_HEADERS: { boolean: true },
		SESSION_SECRET: { secret: true, pattern: /^.{32,}$/, expected: 'at least 32 characters' },
	});

	test('lists each issue in schema order with its value and expectation', () => {
		let caught: unknown;

		try {
			validateEnv(schema, {
				QUEUE_DRIVER: 'Redis',
				PORT: 'abc',
				AUTH_DEV_HEADERS: '1',
				SESSION_SECRET: 'short-secret',
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(EnvValidationError);
		expect(caught).toBeInstanceOf(Error);

		const error = caught as EnvValidationError;

		expect(error.name).toBe('EnvValidationError');
		expect(error.message).toBe(
			[
				'Invalid environment:',
				'  DATABASE_URL: expected a value (required)',
				'  QUEUE_DRIVER="Redis": expected one of sync, redis',
				'  PORT="abc": expected an integer between 1 and 65535',
				'  AUTH_DEV_HEADERS="1": expected true or false',
				'  SESSION_SECRET: expected at least 32 characters',
			].join('\n'),
		);
		expect(error.issues).toEqual([
			{ name: 'DATABASE_URL', expected: 'a value (required)' },
			{ name: 'QUEUE_DRIVER', value: 'Redis', expected: 'one of sync, redis' },
			{ name: 'PORT', value: 'abc', expected: 'an integer between 1 and 65535' },
			{ name: 'AUTH_DEV_HEADERS', value: '1', expected: 'true or false' },
			{ name: 'SESSION_SECRET', expected: 'at least 32 characters' },
		]);
		expect(Object.isFrozen(error.issues)).toBe(true);
		expect(error.issues.every((issue) => Object.isFrozen(issue))).toBe(true);
		expect(error.message).not.toContain('short-secret');
	});

	test('accepts exact choices and flags only', () => {
		expect(
			validateEnv(schema, {
				DATABASE_URL: 'postgres://app.example/app',
				QUEUE_DRIVER: 'redis',
				AUTH_DEV_HEADERS: 'false',
			}),
		).toEqual({
			DATABASE_URL: 'postgres://app.example/app',
			QUEUE_DRIVER: 'redis',
			PORT: '3000',
			AUTH_DEV_HEADERS: 'false',
		});

		for (const flag of ['TRUE', 'yes', '0', 'True']) {
			expect(() => validateEnv({ FLAG: { boolean: true } }, { FLAG: flag })).toThrow(
				`FLAG=${JSON.stringify(flag)}: expected true or false`,
			);
		}

		expect(() => validateEnv({ FLAG: { boolean: true } }, { FLAG: ' true' })).toThrow(
			'FLAG=" true": expected true or false',
		);
	});

	test('repeats only short name-like values, never a URL, key or forged line', () => {
		for (const value of [
			'b\n  OTHER: forged',
			'x'.repeat(25),
			'redis://:password@cache:6379',
			`key_${'a1'.repeat(16)}`,
			'admin@example',
		]) {
			let message = '';

			try {
				validateEnv(
					{ MODE: { oneOf: ['a'] }, PORT: { integer: true } },
					{
						MODE: value,
						PORT: value,
					},
				);
			} catch (error) {
				message = String(error);
			}

			expect(message).toBe(
				'EnvValidationError: Invalid environment:\n  MODE: expected one of a\n  PORT: expected an integer',
			);
		}

		expect(displayableValue('x'.repeat(24))).toBe('x'.repeat(24));
		expect(displayableValue('1.5e3-x_y+z')).toBe('1.5e3-x_y+z');
	});

	test('composed schemas reject a variable declared twice', () => {
		const composed = composeEnvSchemas({ A: { boolean: true } }, { B: { integer: true } });

		expect(Object.keys(composed)).toEqual(['A', 'B']);
		expect(Object.isFrozen(composed)).toBe(true);
		expect(() => composeEnvSchemas({ A: { boolean: true } }, { A: { integer: true } })).toThrow(
			new TypeError('Environment variable "A" is declared by two schemas.'),
		);
	});

	test('never shows a free-form value and describes an unexplained pattern by the pattern', () => {
		let message = '';

		try {
			validateEnv({ API_KEY: { pattern: /^sk_[a-z]+$/ } }, { API_KEY: 'pk_live_leaked' });
		} catch (error) {
			message = String(error);
		}

		expect(message).toContain('API_KEY: expected a value matching /^sk_[a-z]+$/');
		expect(message).not.toContain('pk_live_leaked');
	});

	test('a secret closed-shape rule hides its value too', () => {
		expect(() =>
			validateEnv({ PIN: { integer: true, secret: true } }, { PIN: 'not-a-number' }),
		).toThrow('Invalid environment:\n  PIN: expected an integer');
	});

	test('rejects rule mistakes at once instead of reporting them as environment issues', () => {
		expect(() => validateEnv({ X: { integer: true, boolean: true } }, {})).toThrow(
			new TypeError('Environment rule for "X" may use only one of integer, boolean and oneOf.'),
		);
		expect(() => validateEnv({ X: { boolean: true, oneOf: ['a'] } }, {})).toThrow(TypeError);
		expect(() => validateEnv({ X: { minimum: 1 } }, {})).toThrow(
			new TypeError('Environment integer rule for "X" has invalid bounds.'),
		);
		expect(() => validateEnv({ X: { integer: true, minimum: 1.5 } }, {})).toThrow(TypeError);
		expect(() => validateEnv({ X: { integer: true, maximum: 1.5 } }, {})).toThrow(TypeError);
		expect(() => validateEnv({ X: { integer: true, minimum: 2, maximum: 1 } }, {})).toThrow(
			TypeError,
		);
		for (const oneOf of [[], [''], [1], 'a']) {
			expect(() => validateEnv({ X: { oneOf: oneOf as never } }, {})).toThrow(
				new TypeError('Environment rule for "X" needs a nonempty list of choices.'),
			);
		}
	});

	test('resolveEnv types flags as booleans and choices as their union', () => {
		const resolved = resolveEnv(
			{
				FLAG: { boolean: true, default: 'false' },
				ON: { boolean: true },
				DRIVER: { oneOf: ['log', 'smtp'], default: 'log' },
			},
			{ ON: 'true', DRIVER: 'smtp' },
		);

		const driver: 'log' | 'smtp' = resolved.DRIVER;

		expect(resolved.FLAG).toBe(false);
		expect(resolved.ON).toBe(true);
		expect(driver).toBe('smtp');
	});
});
