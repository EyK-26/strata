import { describe, expect, test } from 'bun:test';

import { postgresTransportCodes } from '@getstrata/core/database/postgresCodes';
import { failureDiagnostics, safeErrorName } from '@getstrata/core/logging/transportErrorCodes';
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
