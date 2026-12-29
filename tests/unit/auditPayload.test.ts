import { describe, expect, test } from 'bun:test';

import { redactAuditPayload } from '../../src/core/audit/auditPayload';

describe('audit JSON redaction', () => {
	test('copies nested JSON without retaining caller objects or secret values', () => {
		const input = {
			name: 'changed',
			password: 'never-store',
			items: [{ access_token: 'never-export', count: 2 }],
			previous: { clientSecret: 'private', enabled: false },
		};

		const result = redactAuditPayload(input);

		expect(result).toEqual({
			name: 'changed',
			password: '[REDACTED]',
			items: [{ access_token: '[REDACTED]', count: 2 }],
			previous: { clientSecret: '[REDACTED]', enabled: false },
		});
		expect(result.items).not.toBe(input.items);
		expect(input.password).toBe('never-store');
		expect(redactAuditPayload()).toEqual({});
	});

	test('keeps text that PostgreSQL can store, in values and in keys', () => {
		expect(
			redactAuditPayload({
				'na\0me': 'a\0b',
				names: ['a\ud800b', { 'half\udc00': 'whole \u{1F600}' }],
			}),
		).toEqual({
			'na\uFFFDme': 'a\uFFFDb',
			names: ['a\uFFFDb', { 'half\uFFFD': 'whole \u{1F600}' }],
		});
	});

	test('rejects non-JSON values, cycles, sparse arrays and accessors without invoking them', () => {
		let invoked = false;

		const accessor = Object.defineProperty({}, 'value', {
			enumerable: true,
			get() {
				invoked = true;
				throw new Error('must not execute');
			},
		});

		const cycle: Record<string, unknown> = {};

		const invalidArray = new Array(1);

		Object.defineProperty(invalidArray, 'extra', { enumerable: true, value: 'not-an-index' });

		cycle.self = cycle;
		for (const value of [
			undefined,
			NaN,
			Infinity,
			new Date(),
			() => {},
			1n,
			cycle,
			accessor,
			new Array(2),
			invalidArray,
		]) {
			expect(() => redactAuditPayload({ value })).toThrow(TypeError);
		}

		expect(invoked).toBe(false);
	});

	test('bounds depth and volume, and preserves own special keys', () => {
		let deep: Record<string, unknown> = {};

		for (let depth = 0; depth < 22; depth++) {
			deep = { child: deep };
		}

		expect(() => redactAuditPayload(deep)).toThrow(TypeError);
		expect(() => redactAuditPayload({ values: Array.from({ length: 10001 }, () => 1) })).toThrow(
			TypeError,
		);
		const special = JSON.parse('{"__proto__":{"name":"kept"}}');

		const copied = redactAuditPayload(special);

		expect(Object.hasOwn(copied, '__proto__')).toBe(true);
		expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
	});
});
