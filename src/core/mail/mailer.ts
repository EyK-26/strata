import { isIP } from 'node:net';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { CORE_MAIL_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import type { SocketHandler, TLSOptions } from 'bun';

import { isProductionEnv } from '../runtime/appEnv';
import { smtpEhloHost } from '../runtime/appKeyPrefix';

import { smtpFailure } from './smtpCodes';
import {
	assertSafeSmtpAddress,
	assertSafeSmtpField,
	buildSmtpPayload,
	encodeBase64,
	smtpEnvelopeAddress,
} from './smtpMessage.ts';

interface MailMessage {
	to: string;
	subject: string;
	body: string;
	html?: string;
	signal?: AbortSignal;
}

interface MailSender {
	send(message: MailMessage): Promise<void>;
}

/** A mail transport implements the same minimal sending capability. */
interface MailDriver extends MailSender {}

interface SmtpConfig {
	host: string;
	port: number;
	username?: string;
	password?: string;
	from: string;
	secure: boolean;
	/** Explicit plaintext exception for unauthenticated loopback development relays. */
	allowInsecureLocal?: boolean;
	timeoutMs?: number;
	ehloHost?: string;
	tls?: Pick<TLSOptions, 'ca' | 'serverName'>;
}

type SmtpTransport = (config: SmtpConfig, message: MailMessage) => Promise<void>;

const MAIL_DRIVERS = ['log', 'smtp'] as const;

/** The typed mail variables the framework reads, with the defaults its readers apply. */
const mailEnvSchema = defineEnvSchema({
	MAIL_DRIVER: { oneOf: MAIL_DRIVERS, default: 'log' },
	MAIL_PORT: { integer: true, minimum: 1, maximum: 65535, default: '587' },
	MAIL_SECURE: { boolean: true, default: 'false' },
	MAIL_ALLOW_INSECURE_LOCAL: { boolean: true, default: 'false' },
	MAIL_TIMEOUT_MS: { integer: true, minimum: 1, maximum: 2147483647 },
});

function resolveSmtpConfig(env: Readonly<Record<string, string | undefined>>): SmtpConfig {
	const { MAIL_PORT, MAIL_SECURE, MAIL_ALLOW_INSECURE_LOCAL, MAIL_TIMEOUT_MS } = mailEnvSchema;

	const values = resolveEnv(
		{ MAIL_PORT, MAIL_SECURE, MAIL_ALLOW_INSECURE_LOCAL, MAIL_TIMEOUT_MS },
		env,
	);

	const host = env.MAIL_HOST?.trim();

	if (!host) {
		throw new Error('MAIL_DRIVER="smtp" requires MAIL_HOST to be set.');
	}

	const from = env.MAIL_FROM?.trim();

	if (!from) {
		throw new Error('MAIL_DRIVER="smtp" requires MAIL_FROM to be set.');
	}

	if (values.MAIL_ALLOW_INSECURE_LOCAL && isProductionEnv(env)) {
		throw new Error('MAIL_ALLOW_INSECURE_LOCAL is not allowed in production.');
	}

	return snapshotSmtpConfig({
		host,
		ehloHost: smtpEhloHost(env),
		port: values.MAIL_PORT,
		from,
		secure: values.MAIL_SECURE,
		allowInsecureLocal: values.MAIL_ALLOW_INSECURE_LOCAL,
		...(values.MAIL_TIMEOUT_MS !== undefined ? { timeoutMs: values.MAIL_TIMEOUT_MS } : {}),
		...(env.MAIL_USERNAME?.trim() ? { username: env.MAIL_USERNAME.trim() } : {}),
		...(env.MAIL_PASSWORD?.trim() ? { password: env.MAIL_PASSWORD.trim() } : {}),
	});
}

function isLoopbackSmtpHost(host: string): boolean {
	const name = host.toLowerCase();

	return name === 'localhost' || name === '::1' || (isIP(name) === 4 && name.startsWith('127.'));
}

function snapshotSmtpConfig(config: SmtpConfig): Readonly<SmtpConfig> {
	if (
		typeof config.host !== 'string' ||
		!config.host.trim() ||
		/[\r\n\0]/.test(config.host) ||
		!Number.isInteger(config.port) ||
		config.port < 1 ||
		config.port > 65535
	) {
		throw new RangeError('SMTP requires a host and a port between 1 and 65535.');
	}

	if (typeof config.secure !== 'boolean') {
		throw new TypeError('SMTP secure must be a boolean.');
	}

	if (Boolean(config.username) !== Boolean(config.password)) {
		throw new Error('SMTP authentication requires both username and password.');
	}

	if (config.username) {
		assertSafeSmtpField(config.username, 'username');
	}

	if (config.password) {
		assertSafeSmtpField(config.password, 'password');
	}

	if (config.allowInsecureLocal !== undefined && typeof config.allowInsecureLocal !== 'boolean') {
		throw new TypeError('SMTP allowInsecureLocal must be a boolean.');
	}

	if (
		config.allowInsecureLocal &&
		(config.secure || !isLoopbackSmtpHost(config.host) || config.username || config.password)
	) {
		throw new Error('Plaintext SMTP is allowed only for unauthenticated loopback relays.');
	}

	assertSafeSmtpAddress(config.from, 'from');
	const tls = config.tls === undefined ? undefined : Object.freeze(structuredClone(config.tls));

	if (tls && Array.isArray(tls.ca)) {
		Object.freeze(tls.ca);
	}

	return Object.freeze({
		host: config.host,
		port: config.port,
		from: config.from,
		secure: config.secure,
		allowInsecureLocal: config.allowInsecureLocal ?? false,
		timeoutMs: smtpTimeout(config.timeoutMs),
		ehloHost: (config.ehloHost ?? 'strata.local').replace(/[^a-zA-Z0-9.-]/g, '') || 'strata.local',
		...(config.username ? { username: config.username, password: config.password } : {}),
		...(tls ? { tls } : {}),
	});
}

function redactMailBody(body: string): string {
	return body
		.replace(/https?:\/\/[^\s]+/giu, '[redacted-url]')
		.replace(/[?&](token|signature|expires|code)=[^&\s]+/giu, '[redacted-query]');
}

function smtpTimeout(value = 10000): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
		throw new RangeError('SMTP timeoutMs must be a positive integer within the timer range.');
	}

	return value;
}

async function defaultSmtpTransport(config: SmtpConfig, message: MailMessage): Promise<void> {
	config = snapshotSmtpConfig(config);
	const timeoutMs = smtpTimeout(config.timeoutMs);

	// snapshotSmtpConfig always sets a sanitized, non-empty EHLO host.
	const ehloHost = config.ehloHost ?? 'strata.local';

	const fromHeader = assertSafeSmtpAddress(config.from, 'from');

	const toHeader = assertSafeSmtpAddress(message.to, 'to');

	assertSafeSmtpField(message.subject, 'subject');
	const fromEnvelope = smtpEnvelopeAddress(config.from, 'from');

	const toEnvelope = smtpEnvelopeAddress(message.to, 'to');

	if (/[^\x21-\x7e]/u.test(fromEnvelope + toEnvelope)) {
		throw new Error('Default SMTP transport requires ASCII envelopes; SMTPUTF8 is not negotiated.');
	}

	for (const address of [fromEnvelope, toEnvelope]) {
		const at = address.lastIndexOf('@');

		if (Buffer.byteLength(address) > 254 || Buffer.byteLength(address.slice(0, at)) > 64) {
			throw new RangeError('SMTP envelope address exceeds the path/local-part length limit.');
		}
	}

	message.signal?.throwIfAborted();

	let socket: import('bun').Socket<undefined> | undefined;

	let rawSocket: import('bun').Socket<undefined> | undefined;

	let upgrading = false;

	const tlsReady = Promise.withResolvers<void>();

	let finished = false;

	let failed = false;

	let failure: unknown;

	let rejectFailure!: (reason: unknown) => void;

	const failurePromise = new Promise<never>((_, reject) => {
		rejectFailure = reject;
	});

	// A socket may close while no operation is awaiting it; keep rejection observed.
	void failurePromise.catch(() => {});
	const responses: string[] = [];

	const waiters: ((response: string) => void)[] = [];

	let drain: (() => void) | undefined;

	let drainVersion = 0;

	let buffer = '';

	let multilineCode: string | undefined;

	let multilineLines = 0;

	let replyLines: string[] = [];

	let replyBytes = 0;

	const decoder = new TextDecoder();

	const fail = (reason: unknown) => {
		if (finished || failed) {
			return;
		}

		failed = true;
		failure = reason;
		rejectFailure(reason);
		waiters.length = 0;
		drain?.();
		drain = undefined;
		socket?.terminate();
		rawSocket?.terminate();
	};

	const onAbort = () =>
		fail(message.signal?.reason ?? new DOMException('Mail send aborted.', 'AbortError'));

	const timer = setTimeout(
		() =>
			fail(
				Object.assign(new DOMException('SMTP send deadline exceeded.', 'TimeoutError'), {
					cause: { code: smtpFailure.timeout },
				}),
			),
		timeoutMs,
	);

	message.signal?.addEventListener('abort', onAbort, { once: true });

	if (message.signal?.aborted) {
		onAbort();
	}

	const readResponse = async (expected: string[]) => {
		// A complete reply received before EOF remains readable, including final DATA acceptance.
		const queued = responses.shift();

		const response =
			queued ??
			(await Promise.race([
				failed ? Promise.reject(failure) : new Promise<string>((resolve) => waiters.push(resolve)),
				failurePromise,
			]));

		const code = response.slice(0, 3);

		if (!expected.includes(code)) {
			const error = new Error(`Unexpected SMTP response code: ${code}`);

			if (code.startsWith('4')) {
				throw Object.assign(error, { code: smtpFailure.reply4xx });
			}

			if (code.startsWith('5')) {
				throw Object.assign(error, { code: smtpFailure.reply5xx });
			}

			throw error;
		}

		return response;
	};

	const handlers: SocketHandler<undefined> = {
		open(value) {
			socket = value;

			if (failed || finished) {
				value.terminate();
			}
		},
		data(value, chunk) {
			if ((upgrading && value !== socket) || failed || finished) {
				return;
			}

			buffer += decoder.decode(chunk, { stream: true });

			if (Buffer.byteLength(buffer, 'utf8') > 16384) {
				fail(new Error('SMTP response exceeded the buffer limit.'));

				return;
			}

			while (buffer.includes('\r\n')) {
				const index = buffer.indexOf('\r\n');

				const line = buffer.slice(0, index);

				buffer = buffer.slice(index + 2);
				const match = /^([2-5]\d{2})([- ]|$)/.exec(line);

				if (!match || (multilineCode !== undefined && match[1] !== multilineCode)) {
					fail(new Error('Malformed SMTP reply.'));

					return;
				}

				if (++multilineLines > 128) {
					fail(new Error('SMTP reply exceeded the line limit.'));

					return;
				}

				replyBytes += Buffer.byteLength(line, 'utf8') + 2;

				if (replyBytes > 16384) {
					fail(new Error('SMTP response exceeded the buffer limit.'));

					return;
				}

				replyLines.push(line);

				if (match[2] === '-') {
					multilineCode = match[1];
					continue;
				}

				multilineCode = undefined;
				multilineLines = 0;
				const response = replyLines.join('\r\n');

				replyLines = [];
				replyBytes = 0;
				const waiter = waiters.shift();

				if (waiter) {
					waiter(response);
				} else {
					responses.push(response);

					if (responses.length > 32) {
						fail(new Error('Too many buffered SMTP replies.'));

						return;
					}
				}
			}
		},
		drain() {
			drainVersion++;
			const waiting = drain;

			drain = undefined;
			waiting?.();
		},
		end() {
			fail(new Error('SMTP peer closed before the send completed.'));
		},
		close() {
			fail(new Error('SMTP connection closed before the send completed.'));
		},
		error(_socket, cause) {
			fail(
				Object.assign(new Error('SMTP socket failed.', { cause }), { code: smtpFailure.socket }),
			);
		},
		connectError(_socket, cause) {
			fail(
				Object.assign(new Error('SMTP connection failed.', { cause }), {
					code: smtpFailure.connection,
				}),
			);
		},
		handshake(value, success, authorizationError) {
			if (!success || authorizationError || !value.authorized) {
				fail(
					Object.assign(new Error('SMTP TLS verification failed.'), {
						code: smtpFailure.tlsVerification,
					}),
				);

				return;
			}

			tlsReady.resolve();
		},
	};

	try {
		const connecting = Bun.connect<undefined>({
			hostname: config.host,
			port: config.port,
			...(config.secure
				? {
						tls: {
							...config.tls,
							serverName: config.tls?.serverName ?? config.host,
							rejectUnauthorized: true,
						},
					}
				: {}),
			socket: handlers,
		});

		// Connect may settle after cancellation; never leave its late socket open.
		void connecting.then(
			(value) => {
				socket = value;

				if (failed || finished) {
					value.terminate();
				}
			},
			() => {},
		);
		const connected = await Promise.race([connecting, failurePromise]);

		socket = connected;

		const write = async (text: string) => {
			const bytes = Buffer.from(text, 'utf8');

			let offset = 0;

			while (offset < bytes.length) {
				if (failed) {
					throw failure;
				}

				const version = drainVersion;

				const written = socket?.write(bytes.subarray(offset)) ?? -1;

				if (written < 0) {
					throw new Error('SMTP socket write failed.');
				}

				offset += written;

				if (offset < bytes.length && version === drainVersion) {
					await Promise.race([
						new Promise<void>((resolve) => {
							drain = resolve;
						}),
						failurePromise,
					]);
				}
			}
		};

		if (config.secure) {
			await Promise.race([tlsReady.promise, failurePromise]);
		}

		await readResponse(['220']);
		await write(`EHLO ${ehloHost}\r\n`);
		const capabilities = await readResponse(['250']);

		if (!config.secure && !config.allowInsecureLocal) {
			if (!capabilities.split('\r\n').some((line) => /^250[ -]STARTTLS(?:\s|$)/i.test(line))) {
				throw new Error('SMTP server must advertise STARTTLS.');
			}

			await write('STARTTLS\r\n');
			await readResponse(['220']);

			if (failed) {
				throw failure;
			}

			// No unauthenticated reply may be carried across the TLS boundary.
			if (buffer || responses.length || replyLines.length || decoder.decode()) {
				throw new Error('Unexpected plaintext data at the STARTTLS boundary.');
			}

			upgrading = true;
			const upgraded = connected.upgradeTLS<undefined>({
				tls: {
					...config.tls,
					serverName: config.tls?.serverName ?? config.host,
					rejectUnauthorized: true,
				},
				socket: handlers,
			});

			rawSocket = upgraded[0];
			socket = upgraded[1];
			await Promise.race([tlsReady.promise, failurePromise]);
			await write(`EHLO ${ehloHost}\r\n`);
			await readResponse(['250']);
		}

		if (config.username && config.password) {
			await write('AUTH LOGIN\r\n');
			await readResponse(['334']);
			await write(`${encodeBase64(config.username)}\r\n`);
			await readResponse(['334']);
			await write(`${encodeBase64(config.password)}\r\n`);
			await readResponse(['235']);
		}

		await write(`MAIL FROM:<${fromEnvelope}>\r\n`);
		await readResponse(['250']);
		await write(`RCPT TO:<${toEnvelope}>\r\n`);
		await readResponse(['250', '251']);
		await write('DATA\r\n');
		await readResponse(['354']);
		await write(buildSmtpPayload(fromHeader, { ...message, to: toHeader }));
		await readResponse(['250']);
		// Final DATA 250 is known acceptance. QUIT failure must not turn it into a retry.
		finished = true;
		try {
			socket?.write('QUIT\r\n');
		} catch {
			/* best-effort session cleanup */
		}
	} finally {
		finished = true;
		clearTimeout(timer);
		message.signal?.removeEventListener('abort', onAbort);
		waiters.length = 0;
		responses.length = 0;
		drain = undefined;
		socket?.end();
	}
}

class LogMailDriver implements MailDriver {
	async send(message: MailMessage): Promise<void> {
		console.log(
			JSON.stringify({
				level: 'info',
				channel: 'mail',
				to: message.to,
				subject: message.subject,
				body: redactMailBody(message.body),
				...(message.html ? { htmlBytes: Buffer.byteLength(message.html, 'utf8') } : {}),
			}),
		);
	}
}

class SmtpMailDriver implements MailDriver {
	private readonly config: Readonly<SmtpConfig>;
	constructor(
		config: SmtpConfig,
		private readonly transport: SmtpTransport = defaultSmtpTransport,
	) {
		this.config = snapshotSmtpConfig(config);
	}

	send(message: MailMessage): Promise<void> {
		return this.transport(snapshotSmtpConfig(this.config), message);
	}
}

class Mailer implements MailSender {
	constructor(private readonly driver: MailDriver) {}

	send(message: MailMessage): Promise<void> {
		assertSafeSmtpAddress(message.to, 'to');
		assertSafeSmtpField(message.subject, 'subject');

		return this.driver.send(message);
	}
}

function createMailDriver(env: Readonly<Record<string, string | undefined>>): MailDriver {
	const { MAIL_DRIVER } = mailEnvSchema;

	if (resolveEnv({ MAIL_DRIVER }, env).MAIL_DRIVER === 'smtp') {
		return new SmtpMailDriver(resolveSmtpConfig(env));
	}

	return new LogMailDriver();
}

export type { MailDriver, MailMessage, MailSender, SmtpConfig, SmtpTransport };
export {
	MAIL_DRIVERS,
	mailEnvSchema,
	assertSafeSmtpAddress,
	assertSafeSmtpField,
	buildSmtpPayload,
	CORE_MAIL_TOKEN,
	createMailDriver,
	defaultSmtpTransport,
	LogMailDriver,
	Mailer,
	redactMailBody,
	resolveSmtpConfig,
	SmtpMailDriver,
	smtpEnvelopeAddress,
	snapshotSmtpConfig,
};

export { transportErrorCodes } from '../logging/transportErrorCodes';
