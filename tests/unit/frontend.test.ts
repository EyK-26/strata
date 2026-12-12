import { afterEach, describe, expect, test } from 'bun:test';

import { EnvValidationError } from '@getstrata/core/config/envSchema';

import {
	FRONTEND_MODE_PATTERN,
	FRONTEND_MODES,
	isViewsEnabled,
	isViewsMode,
	parseFrontendMode,
	readFrontendMode,
} from '../../src/config/frontend';
import { restoreEnvVar } from '../helpers/restoreEnv';

describe('frontend mode', () => {
	const previousMode = process.env.FRONTEND_MODE;

	afterEach(() => {
		restoreEnvVar('FRONTEND_MODE', previousMode);
	});

	test('defaults to api mode', () => {
		delete process.env.FRONTEND_MODE;

		expect(readFrontendMode()).toBe('api');
		expect(isViewsEnabled()).toBe(false);
	});

	test('enables views for React rendering', () => {
		process.env.FRONTEND_MODE = 'react';

		expect(readFrontendMode()).toBe('react');
		expect(isViewsEnabled()).toBe(true);
	});

	test('parseFrontendMode applies the framework schema rule, exact and without echoing a URL', () => {
		const expected = 'one of api, react';

		expect(parseFrontendMode('react')).toBe('react');
		// Padding is an error here as in the boot schema, not trimmed into a valid mode.
		expect(() => parseFrontendMode(' react ')).toThrow(
			new EnvValidationError([{ name: 'FRONTEND_MODE', value: ' react ', expected }]),
		);
		expect(() => parseFrontendMode('https://user:secret@example.test')).toThrow(
			`Invalid environment:\n  FRONTEND_MODE: expected ${expected}`,
		);
		expect(parseFrontendMode(undefined)).toBe('api');
		expect(parseFrontendMode(' ')).toBe('api');
		expect(isViewsMode('react')).toBe(true);
		expect(isViewsMode('api')).toBe(false);
		expect(FRONTEND_MODES).toEqual(['api', 'react']);
		for (const mode of FRONTEND_MODES) {
			expect(FRONTEND_MODE_PATTERN.test(mode)).toBe(true);
		}

		for (const invalid of ['server-htmx', 'spa-react', 'hybrid', 'garbage']) {
			expect(FRONTEND_MODE_PATTERN.test(invalid)).toBe(false);
			expect(() => parseFrontendMode(invalid)).toThrow('FRONTEND_MODE');
		}
	});
});
