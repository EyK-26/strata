import { describe, expect, spyOn, test } from 'bun:test';

import { applyCasts, dehydrateValue, filterMassAssignable, op } from '#core/database/model';
import { buildSelectQuery } from '#core/database/query';
import { postgresDialect } from '#core/database/sqlDialects';
import { defineTable } from '#core/database/table';

import { isAllowedMimeType } from '../../../src/core/http/uploads';

const notes = defineTable<{ id: number; status: string | null }, 'id'>({
	name: 'notes',
	primaryKey: 'id',
	columns: ['id', 'status'],
});

function whereSql(where: unknown): string {
	const { text } = buildSelectQuery(postgresDialect, notes, { where } as never);

	return text.replace(/\s+/g, ' ').split(' WHERE ')[1] ?? '';
}

describe('not-equal and not-in operators', () => {
	test('ne compiles to <> with a bound parameter', () => {
		expect(whereSql({ status: op({ ne: 'draft' }) })).toBe('"notes"."status" <> $1');
	});

	test('ne null compiles to IS NOT NULL, mirroring eq null', () => {
		expect(whereSql({ status: op({ ne: null }) })).toBe('"notes"."status" IS NOT NULL');
	});

	test('notIn compiles to NOT IN with one placeholder per value', () => {
		expect(whereSql({ status: op({ notIn: ['a', 'b'] }) })).toBe(
			'"notes"."status" NOT IN ($1, $2)',
		);
	});

	test('notIn with no values excludes nothing', () => {
		expect(whereSql({ status: op({ notIn: [] }) })).toBe('1 = 1');
	});

	test('in with no values still matches nothing', () => {
		expect(whereSql({ status: op({ in: [] }) })).toBe('1 = 0');
	});

	test('ne and notIn combine with other operators on the same column', () => {
		expect(whereSql({ status: op({ ne: 'draft', notIn: ['x'] }) })).toBe(
			'"notes"."status" <> $1 AND "notes"."status" NOT IN ($2)',
		);
	});
});

describe('unknown query operators', () => {
	test('an unsupported operator throws instead of dropping the filter', () => {
		expect(() => whereSql({ status: op({ nope: 'x' } as never) })).toThrow(
			/Unsupported query operator/,
		);
	});

	test('the error names the offending key and the supported set', () => {
		expect(() => whereSql({ status: op({ notEqual: 'x' } as never) })).toThrow(/notEqual/);
		expect(() => whereSql({ status: op({ notEqual: 'x' } as never) })).toThrow(/notIn/);
	});
});

describe('upload mime allowlist', () => {
	test('accepts types on the allowlist', () => {
		expect(isAllowedMimeType('image/png')).toBe(true);
		expect(isAllowedMimeType('IMAGE/PNG')).toBe(true);
		expect(isAllowedMimeType('text/csv; charset=utf-8')).toBe(true);
	});

	test('rejects a declared octet-stream instead of allowing it', () => {
		delete process.env.UPLOAD_ALLOW_UNKNOWN_MIME;
		expect(isAllowedMimeType('application/octet-stream')).toBe(false);
		expect(isAllowedMimeType('application/octet-stream; charset=x')).toBe(false);
	});

	test('rejects a missing or blank content type', () => {
		delete process.env.UPLOAD_ALLOW_UNKNOWN_MIME;
		expect(isAllowedMimeType('')).toBe(false);
		expect(isAllowedMimeType('   ')).toBe(false);
	});

	test('UPLOAD_ALLOW_UNKNOWN_MIME=true restores the permissive behaviour', () => {
		process.env.UPLOAD_ALLOW_UNKNOWN_MIME = 'true';
		expect(isAllowedMimeType('application/octet-stream', true)).toBe(true);
		delete process.env.UPLOAD_ALLOW_UNKNOWN_MIME;
	});

	test('only the exact string true opts in', () => {
		for (const value of ['1', 'yes', 'TRUE', 'on']) {
			process.env.UPLOAD_ALLOW_UNKNOWN_MIME = value;
			expect(isAllowedMimeType('application/octet-stream')).toBe(false);
		}

		delete process.env.UPLOAD_ALLOW_UNKNOWN_MIME;
	});

	test('still rejects executable and markup types', () => {
		expect(isAllowedMimeType('text/html')).toBe(false);
		expect(isAllowedMimeType('application/x-httpd-php')).toBe(false);
	});
});

describe('mass assignment policy', () => {
	test('an undeclared model fails loudly instead of dropping every attribute', () => {
		expect(() => filterMassAssignable(undefined, undefined, { title: 'x' })).toThrow(
			/Mass assignment is not configured/,
		);
	});

	test('the error explains both ways to opt in', () => {
		expect(() => filterMassAssignable(undefined, undefined, { title: 'x' })).toThrow(/\$fillable/);
		expect(() => filterMassAssignable(undefined, undefined, { title: 'x' })).toThrow(/\$guarded/);
	});

	test('an undeclared model with no attributes is still a no-op', () => {
		expect(filterMassAssignable(undefined, undefined, {})).toEqual({});
	});

	test("guarded [] allows everything, matching Laravel's default", () => {
		expect(filterMassAssignable(undefined, [], { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
	});

	test('explicit guarded true still blocks everything without throwing', () => {
		expect(filterMassAssignable(undefined, true, { a: 1 })).toEqual({});
	});

	test('fillable and guarded keep their existing semantics', () => {
		expect(filterMassAssignable(['a'], undefined, { a: 1, b: 2 })).toEqual({ a: 1 });
		expect(filterMassAssignable(undefined, ['b'], { a: 1, b: 2 })).toEqual({ a: 1 });
		expect(filterMassAssignable(undefined, ['*'], { a: 1 })).toEqual({});
	});
});

describe('hashed cast', async () => {
	test('hashes a plaintext value on write', async () => {
		const stored = (await dehydrateValue('secret', 'hashed')) as string;

		expect(stored).not.toBe('secret');
		expect(stored.startsWith('$argon2id$')).toBe(true);
		expect(await Bun.password.verify('secret', stored)).toBe(true);
	});

	test('hashes text that looks like a password hash', async () => {
		const submitted = [
			await Bun.password.hash('other', { algorithm: 'bcrypt', cost: 4 }),
			await Bun.password.hash('other', { algorithm: 'argon2id', memoryCost: 8, timeCost: 1 }),
		];

		for (const text of submitted) {
			const stored = String(await dehydrateValue(text, 'hashed'));

			expect(stored).not.toBe(text);
			expect(await Bun.password.verify(text, stored)).toBe(true);
		}
	});

	test('leaves null and undefined alone', async () => {
		expect(await dehydrateValue(null, 'hashed')).toBeNull();
		expect(await dehydrateValue(undefined, 'hashed')).toBeUndefined();
	});

	test('starts both hashes before either resolves and awaits both results', async () => {
		let finishPassword!: (value: string) => void;

		let finishPin!: (value: string) => void;

		const password = new Promise<string>((resolve) => {
			finishPassword = resolve;
		});

		const pin = new Promise<string>((resolve) => {
			finishPin = resolve;
		});

		const hash = spyOn(Bun.password, 'hash').mockReturnValueOnce(password).mockReturnValueOnce(pin);

		const input = { password: 'password-plain', pin: 'pin-plain', count: '2' };

		const writing = applyCasts(
			input,
			{ password: 'hashed', pin: 'hashed', count: 'int' },
			'dehydrate',
		);

		let settled = false;

		void writing.then(() => {
			settled = true;
		});
		try {
			expect(hash).toHaveBeenCalledTimes(2);
			expect(hash.mock.calls.map(([value]) => value)).toEqual(['password-plain', 'pin-plain']);
			input.password = 'changed';
			input.pin = 'changed';
			finishPin('$2b$12$pin');
			await pin;
			expect(settled).toBe(false);
			finishPassword('$2b$12$password');
			expect(await writing).toEqual({ password: '$2b$12$password', pin: '$2b$12$pin', count: 2 });
			expect(input).toEqual({ password: 'changed', pin: 'changed', count: '2' });
		} finally {
			finishPassword('$2b$12$password');
			finishPin('$2b$12$pin');
			await writing;
			hash.mockRestore();
		}
	});
});
