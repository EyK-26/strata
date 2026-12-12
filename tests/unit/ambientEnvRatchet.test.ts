import { describe, expect, test } from 'bun:test';

import {
	ambientDefaultHelpers,
	checkAmbientEnvRatchet,
	countAmbientEnvReads,
} from '../../scripts/check-ambient-env.ts';

describe('ambient environment ratchet', () => {
	test('counts process.env reads in every form, but not comments, strings or other objects', () => {
		expect(
			countAmbientEnvReads(
				[
					'const a = process.env.A;',
					"const b = process['env'];",
					'const { C } = process.env;',
					'// process.env.D',
					"const e = 'process.env.E';",
					'const f = other.env.F;',
					'const g = process.argv;',
				].join('\n'),
			),
		).toBe(3);
	});

	test('finds helpers whose parameter defaults to process.env, declared either way', () => {
		const helpers = ambientDefaultHelpers(
			[
				'export function a(env = process.env) {}',
				'const b = (key: string, env: Env = process.env) => key;',
				'const c = function (x = 1, y = 2, env = process.env) {};',
				'function d(env = {}) {}',
			].join('\n'),
		);

		expect([...helpers]).toEqual([
			['a', 0],
			['b', 1],
			['c', 2],
		]);
	});

	test('counts calls that leave the environment argument out, not calls that pass it', () => {
		const helpers = new Map([
			['isProductionEnv', 0],
			['requireConfiguredSecret', 2],
		]);

		expect(
			countAmbientEnvReads(
				[
					'isProductionEnv();',
					'isProductionEnv(env);',
					"requireConfiguredSecret(['K'], 'kind');",
					"requireConfiguredSecret(['K'], 'kind', env);",
					'requireConfiguredSecret(...args);',
					'other.isProductionEnv();',
				].join('\n'),
				'source.ts',
				helpers,
			),
		).toBe(2);
	});

	test('a file counts its own helpers when none are given', () => {
		expect(countAmbientEnvReads('function a(env = process.env) {}\na();\na({});')).toBe(2);
	});

	test('passes only when the count equals the limit', () => {
		expect(checkAmbientEnvRatchet(5, 5)).toEqual([]);
		expect(checkAmbientEnvRatchet(6, 5)[0]).toContain(
			'Found 6 ambient environment reads in src/core and src/bootstrap (limit 5)',
		);
		expect(checkAmbientEnvRatchet(4, 5)[0]).toContain(
			'Lower AMBIENT_ENV_LIMIT in scripts/check-ambient-env.ts to 4.',
		);
	});
});
