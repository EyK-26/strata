import { describe, expect, test } from 'bun:test';

import { postgresTransportCodes } from '@getstrata/core/database/postgresCodes';
import {
	describeThrownValue,
	failureDiagnostics,
	safeErrorName,
} from '@getstrata/core/logging/transportErrorCodes';
import { transportErrorCodes } from '@getstrata/core/mail/mailer';
import { redisTransportCodes } from '@getstrata/core/queue/redisCodes';

describe('redacted transport diagnostics', () => {
	test('recognizes SMTP, native drivers and network errors through aggregate and cause chains', () => {
		const codes = [
			'SMTP_SOCKET_FAILED',
			'SMTP_CONNECTION_FAILED',
			'ERR_POSTGRES_SERVER_ERROR',
			'ERR_REDIS_CONNECTION_CLOSED',
			'ECONNREFUSED',
			'ECONNRESET',
			'EPIPE',
			'ETIMEDOUT',
			'ENOTFOUND',
			'EAI_AGAIN',
		];

		const errors = codes.map((code) => Object.assign(new Error('secret'), { code }));

		expect(
			transportErrorCodes(
				new Error('private', {
					cause: new AggregateError([new AggregateError(errors), 'raw', { code: 'secret' }]),
				}),
			),
		).toEqual(codes);
	});
	test('recognizes every listed native connection, authentication and TLS code', () => {
		for (const code of [...postgresTransportCodes, ...redisTransportCodes, 'EPROTO']) {
			expect(transportErrorCodes(Object.assign(new Error('secret'), { code }))).toEqual([code]);
		}

		expect(postgresTransportCodes).toContain('ERR_POSTGRES_TLS_UPGRADE_FAILED');
		expect(postgresTransportCodes).toContain('ERR_POSTGRES_AUTHENTICATION_FAILED_PBKDF2');
		expect(redisTransportCodes).toContain('ERR_REDIS_TLS_UPGRADE_FAILED');
		expect(redisTransportCodes).toContain('ERR_REDIS_TLS_NOT_AVAILABLE');
	});
	test('names a failure by its class without reading messages or invoking getters', () => {
		class LedgerUnavailableError extends Error {}

		Object.defineProperty(LedgerUnavailableError.prototype, 'name', {
			value: 'LedgerUnavailableError',
		});

		let reads = 0;

		const getterName = Object.defineProperty(new Error('secret'), 'name', {
			get() {
				reads++;

				return 'Secret';
			},
		});

		const hostile = Object.setPrototypeOf(
			new Error('secret'),
			new Proxy(
				{},
				{
					getOwnPropertyDescriptor() {
						throw new Error('redacted');
					},
				},
			),
		);

		expect(safeErrorName(new TypeError('secret'))).toBe('TypeError');
		expect(safeErrorName(new LedgerUnavailableError('secret'))).toBe('LedgerUnavailableError');
		expect(safeErrorName(Object.assign(new Error('secret'), { name: 'with spaces: secret' }))).toBe(
			'Error',
		);
		expect(safeErrorName(getterName)).toBe('Error');
		expect(reads).toBe(0);
		expect(safeErrorName(Object.setPrototypeOf(new Error('secret'), null))).toBe('Error');
		expect(safeErrorName(hostile)).toBe('Error');
		expect(safeErrorName('secret')).toBe('NonError');
		expect(safeErrorName({ name: 'Secret' })).toBe('NonError');
		expect(
			failureDiagnostics(
				new AggregateError([Object.assign(new Error('secret'), { code: 'ECONNRESET' })]),
			),
		).toEqual({ errorName: 'AggregateError', codes: ['ECONNRESET'] });
	});
	test('skips getters and hostile nodes without dropping safe siblings', () => {
		let reads = 0;

		const getter = {
			get() {
				reads++;

				return 'secret';
			},
		};

		const group = new AggregateError([
			new Proxy(
				{},
				{
					getOwnPropertyDescriptor() {
						throw new Error('redacted');
					},
				},
			),
			{},
			Object.defineProperties({}, { code: getter, cause: getter, errors: getter }),
			Object.setPrototypeOf(new Error('private'), Object.defineProperty({}, 'code', getter)),
			Object.create({ code: 'ENOTFOUND' }),
			Object.setPrototypeOf(new Error('private'), Object.create({ code: 'ENOTFOUND' })),
			{ code: 'EPIPE' },
		]);

		Object.defineProperty(group.errors, 1, getter);
		expect(transportErrorCodes(group)).toEqual(['EPIPE']);
		expect(reads).toBe(0);
	});
	test('bounds depth, breadth, cycles and total diagnostics', () => {
		let cause: unknown = { code: 'ETIMEDOUT' };

		for (let i = 0; i < 5; i++) {
			cause = { cause };
		}

		expect(transportErrorCodes(cause)).toEqual([]);
		const group = new AggregateError([]);

		group.errors.push(group, ...Array.from({ length: 100 }, () => ({ code: 'ENOTFOUND' })));
		expect(transportErrorCodes(group)).toEqual(Array<string>(15).fill('ENOTFOUND'));
		const bounded = new AggregateError(
			Array.from(
				{ length: 8 },
				(_, index) =>
					new Error('wrapper', {
						cause: Object.assign(new Error('leaf'), {
							code: index === 7 ? 'EPIPE' : 'ENOTFOUND',
						}),
					}),
			),
		);

		expect(transportErrorCodes(bounded)).toEqual(Array<string>(7).fill('ENOTFOUND'));
	});
});

describe('describing a thrown value', () => {
	test('gives an Error its stack or message and any other value its string form', () => {
		const error = new TypeError('broken');

		expect(describeThrownValue(error)).toBe(error.stack ?? '');
		expect(describeThrownValue(error, 'message')).toBe('broken');
		expect(describeThrownValue(Object.assign(new Error('no stack'), { stack: undefined }))).toBe(
			'no stack',
		);
		expect(describeThrownValue(Object.assign(new Error('numeric'), { stack: 42 }))).toBe('42');
		expect(describeThrownValue('text')).toBe('text');
		expect(describeThrownValue(undefined)).toBe('undefined');
		expect(describeThrownValue(Symbol('tag'))).toBe('Symbol(tag)');
		expect(describeThrownValue({ toString: () => 'custom' })).toBe('custom');
	});

	test('describes a value with no string form by its kind, without throwing', () => {
		const { proxy, revoke } = Proxy.revocable({}, {});

		revoke();
		const unreadable = Object.defineProperty(new RangeError('x'), 'message', {
			get() {
				throw new Error('no message');
			},
		});

		expect(describeThrownValue(Object.create(null))).toBe('Unprintable thrown value (NonError).');
		expect(describeThrownValue(proxy, 'message')).toBe('Unprintable thrown value (NonError).');
		expect(
			describeThrownValue({
				[Symbol.toPrimitive]() {
					throw new Error('no primitive');
				},
			}),
		).toBe('Unprintable thrown value (NonError).');
		expect(describeThrownValue(unreadable, 'message')).toBe(
			'Unprintable thrown value (RangeError).',
		);
	});
});

test('permission failures retain the safe operation category without SQL or parameters', () => {
	const failure = Object.assign(new Error('private query'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno: '42501',
	});

	expect(failureDiagnostics(failure)).toEqual({
		errorName: 'Error',
		codes: ['ERR_POSTGRES_INSUFFICIENT_PRIVILEGE'],
	});
});
