import { describe, expect, test } from 'bun:test';

import { postgresTransportCodes } from '#core/database/postgresCodes';
import {
	describeThrownValue,
	failureDiagnostics,
	safeErrorName,
} from '#core/logging/transportErrorCodes';
import { transportErrorCodes } from '#core/mail/mailer';
import { redisTransportCodes, redisUnavailable } from '#core/queue/redisCodes';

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
	test('a Redis reply is named by its first word when that is a known one', () => {
		const replied = (message: string) =>
			Object.assign(new Error(message), { code: 'ERR_REDIS_SERVER_ERROR' });

		for (const [message, code] of [
			["OOM command not allowed when used memory > 'maxmemory'.", 'ERR_REDIS_OOM'],
			['READONLY private', 'ERR_REDIS_READONLY'],
			['NOPERM private', 'ERR_REDIS_NOPERM'],
			['BUSYGROUP private', 'ERR_REDIS_SERVER_ERROR'],
			['PRIVATE text', 'ERR_REDIS_SERVER_ERROR'],
			['', 'ERR_REDIS_SERVER_ERROR'],
		] as const) {
			expect(transportErrorCodes(replied(message)), message).toEqual([code]);
		}

		// Only a server's reply is named by its message.
		expect(transportErrorCodes(new Error('OOM private'))).toEqual([]);

		let reads = 0;

		const hostile = Object.defineProperty(replied(''), 'message', {
			get() {
				reads++;

				return 'OOM private';
			},
		});

		expect(transportErrorCodes(hostile)).toEqual(['ERR_REDIS_SERVER_ERROR']);
		expect(reads).toBe(0);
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

test.each([
	['42501', 'ERR_POSTGRES_INSUFFICIENT_PRIVILEGE'],
	['53300', 'ERR_POSTGRES_TOO_MANY_CONNECTIONS'],
])(
	'a server error of SQLSTATE %s is told by its category, without SQL or parameters',
	(errno, code) => {
		const failure = Object.assign(new Error('private query'), {
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno,
		});

		expect(failureDiagnostics(failure)).toEqual({ errorName: 'Error', codes: [code] });
	},
);

test.each([
	['ERR_REDIS_CONNECTION_CLOSED', 'Connection closed', true],
	['ERR_REDIS_CONNECTION_TIMEOUT', 'Connection timeout', true],
	['ERR_REDIS_IDLE_TIMEOUT', 'Idle timeout', true],
	['ERR_REDIS_SERVER_ERROR', 'BUSY Redis is busy running a script.', true],
	['ERR_REDIS_SERVER_ERROR', 'LOADING Redis is loading the dataset in memory', true],
	['ERR_REDIS_SERVER_ERROR', 'MASTERDOWN Link with MASTER is down', true],
	['ERR_REDIS_SERVER_ERROR', 'MISCONF Redis is configured to save RDB snapshots', true],
	['ERR_REDIS_SERVER_ERROR', "OOM command not allowed when used memory > 'maxmemory'.", true],
	['ERR_REDIS_SERVER_ERROR', "READONLY You can't write against a read only replica.", true],
	['ERR_REDIS_SERVER_ERROR', 'BUSYGROUP Consumer Group name already exists', false],
	['ERR_REDIS_SERVER_ERROR', 'NOPERM this user has no permissions', false],
	['ERR_REDIS_SERVER_ERROR', 'WRONGTYPE Operation against a key', false],
	['ERR_REDIS_SERVER_ERROR', 'ERR unknown command', false],
	['ERR_REDIS_AUTHENTICATION_FAILED', 'WRONGPASS invalid username-password pair', false],
	['ERR_REDIS_AUTHENTICATION_FAILED', 'LOADING', false],
	['ERR_OTHER', 'OOM command not allowed', false],
])('Redis is unavailable for a time: %s, %s: %p', (code, message, expected) => {
	expect(redisUnavailable(Object.assign(new Error(message), { code }))).toBe(expected);
});

test('a failure without a code is no outage of Redis', () => {
	expect(redisUnavailable(new Error('LOADING'))).toBe(false);
	expect(redisUnavailable({ code: 'ERR_REDIS_CONNECTION_CLOSED' })).toBe(false);
	expect(redisUnavailable(undefined)).toBe(false);
});
