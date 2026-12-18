import type { Socket, SocketHandler } from 'bun';

import type { MailMessage } from './mailer.ts';
import { smtpFailure } from './smtpCodes';
import { type SmtpConfig, smtpTimeout, snapshotSmtpConfig } from './smtpConfig.ts';
import {
	assertSafeSmtpAddress,
	assertSafeSmtpField,
	buildSmtpPayload,
	encodeBase64,
	smtpEnvelopeAddress,
} from './smtpMessage.ts';

type SmtpTransport = (config: SmtpConfig, message: MailMessage) => Promise<void>;

/** Validated header and envelope addresses, checked before any connection opens. */
interface SmtpEnvelope {
	readonly fromHeader: string;
	readonly toHeader: string;
	readonly from: string;
	readonly to: string;
}

/** One SMTP session: a socket, its reply parser, bounded writes and a single failure. */
interface SmtpConnection {
	/** Opens the socket and, for implicit TLS, waits for the verified handshake. */
	connect(): Promise<void>;
	read(expected: readonly string[]): Promise<string>;
	command(text: string, expected: readonly string[]): Promise<string>;
	/** Upgrades after the STARTTLS acknowledgement, refusing plaintext carried across it. */
	upgradeTls(): Promise<void>;
	/** Marks final DATA acceptance and sends a best-effort QUIT that cannot fail the send. */
	quit(): void;
	close(): void;
}

const MAX_REPLY_BYTES = 16384;

const MAX_REPLY_LINES = 128;

const MAX_BUFFERED_REPLIES = 32;

function smtpEnvelope(config: Readonly<SmtpConfig>, message: MailMessage): SmtpEnvelope {
	const fromHeader = assertSafeSmtpAddress(config.from, 'from');

	const toHeader = assertSafeSmtpAddress(message.to, 'to');

	assertSafeSmtpField(message.subject, 'subject');
	const from = smtpEnvelopeAddress(config.from, 'from');

	const to = smtpEnvelopeAddress(message.to, 'to');

	if (/[^\x21-\x7e]/u.test(from + to)) {
		throw new Error('Default SMTP transport requires ASCII envelopes; SMTPUTF8 is not negotiated.');
	}

	for (const address of [from, to]) {
		const at = address.lastIndexOf('@');

		if (Buffer.byteLength(address) > 254 || Buffer.byteLength(address.slice(0, at)) > 64) {
			throw new RangeError('SMTP envelope address exceeds the path/local-part length limit.');
		}
	}

	return { fromHeader, toHeader, from, to };
}

/** Sets up session state, the send deadline and cancellation; no I/O until connect(). */
function createSmtpConnection(config: Readonly<SmtpConfig>, signal?: AbortSignal): SmtpConnection {
	let socket: Socket<undefined> | undefined;

	let rawSocket: Socket<undefined> | undefined;

	let upgrading = false;

	const tlsReady = Promise.withResolvers<void>();

	let finished = false;

	let failed = false;

	let failure: unknown;

	const { promise: failurePromise, reject: rejectFailure } = Promise.withResolvers<never>();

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
		fail(signal?.reason ?? new DOMException('Mail send aborted.', 'AbortError'));

	const timer = setTimeout(
		() =>
			fail(
				Object.assign(new DOMException('SMTP send deadline exceeded.', 'TimeoutError'), {
					cause: { code: smtpFailure.timeout },
				}),
			),
		smtpTimeout(config.timeoutMs),
	);

	signal?.addEventListener('abort', onAbort, { once: true });

	if (signal?.aborted) {
		onAbort();
	}

	const settled = <T>(operation: Promise<T>): Promise<T> =>
		Promise.race([operation, failurePromise]);

	/** Splits the byte stream into bounded replies, queueing those that arrive early. */
	const receive = (chunk: Uint8Array) => {
		buffer += decoder.decode(chunk, { stream: true });

		if (Buffer.byteLength(buffer, 'utf8') > MAX_REPLY_BYTES) {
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

			if (++multilineLines > MAX_REPLY_LINES) {
				fail(new Error('SMTP reply exceeded the line limit.'));

				return;
			}

			replyBytes += Buffer.byteLength(line, 'utf8') + 2;

			if (replyBytes > MAX_REPLY_BYTES) {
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

				if (responses.length > MAX_BUFFERED_REPLIES) {
					fail(new Error('Too many buffered SMTP replies.'));

					return;
				}
			}
		}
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

			receive(chunk);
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

	const tls = () => ({
		...config.tls,
		serverName: config.tls?.serverName ?? config.host,
		rejectUnauthorized: true,
	});

	const read = async (expected: readonly string[]): Promise<string> => {
		// A complete reply received before EOF remains readable, including final DATA acceptance.
		const queued = responses.shift();

		const response =
			queued ??
			(await settled<string>(
				failed ? Promise.reject(failure) : new Promise<string>((resolve) => waiters.push(resolve)),
			));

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
				await settled(
					new Promise<void>((resolve) => {
						drain = resolve;
					}),
				);
			}
		}
	};

	let plaintextSocket: Socket<undefined> | undefined;

	return {
		async connect() {
			const connecting = Bun.connect<undefined>({
				hostname: config.host,
				port: config.port,
				...(config.secure ? { tls: tls() } : {}),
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
			plaintextSocket = await settled(connecting);
			socket = plaintextSocket;

			if (config.secure) {
				await settled(tlsReady.promise);
			}
		},
		read,
		async command(text, expected) {
			await write(text);

			return read(expected);
		},
		async upgradeTls() {
			if (failed) {
				throw failure;
			}

			// No unauthenticated reply may be carried across the TLS boundary.
			if (buffer || responses.length || replyLines.length || decoder.decode()) {
				throw new Error('Unexpected plaintext data at the STARTTLS boundary.');
			}

			upgrading = true;
			// connect() resolved before negotiation could reach STARTTLS.
			const upgraded = plaintextSocket?.upgradeTLS<undefined>({ tls: tls(), socket: handlers });

			rawSocket = upgraded?.[0];
			socket = upgraded?.[1];
			await settled(tlsReady.promise);
		},
		quit() {
			// Final DATA 250 is known acceptance. QUIT failure must not turn it into a retry.
			finished = true;
			try {
				socket?.write('QUIT\r\n');
			} catch {
				/* best-effort session cleanup */
			}
		},
		close() {
			finished = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			waiters.length = 0;
			responses.length = 0;
			drain = undefined;
			socket?.end();
		},
	};
}

/** Greeting, EHLO, mandatory STARTTLS unless TLS or the loopback exception applies, then AUTH. */
async function negotiateSmtp(connection: SmtpConnection, config: Readonly<SmtpConfig>) {
	// snapshotSmtpConfig always sets a sanitized, non-empty EHLO host.
	const ehlo = `EHLO ${config.ehloHost ?? 'strata.local'}\r\n`;

	await connection.read(['220']);
	const capabilities = await connection.command(ehlo, ['250']);

	if (!config.secure && !config.allowInsecureLocal) {
		if (!capabilities.split('\r\n').some((line) => /^250[ -]STARTTLS(?:\s|$)/i.test(line))) {
			throw new Error('SMTP server must advertise STARTTLS.');
		}

		await connection.command('STARTTLS\r\n', ['220']);
		await connection.upgradeTls();
		await connection.command(ehlo, ['250']);
	}

	if (config.username && config.password) {
		await connection.command('AUTH LOGIN\r\n', ['334']);
		await connection.command(`${encodeBase64(config.username)}\r\n`, ['334']);
		await connection.command(`${encodeBase64(config.password)}\r\n`, ['235']);
	}
}

/** Envelope, DATA and the dot-stuffed payload; acceptance is final once DATA returns 250. */
async function sendSmtpMessage(
	connection: SmtpConnection,
	envelope: SmtpEnvelope,
	message: MailMessage,
) {
	await connection.command(`MAIL FROM:<${envelope.from}>\r\n`, ['250']);
	await connection.command(`RCPT TO:<${envelope.to}>\r\n`, ['250', '251']);
	await connection.command('DATA\r\n', ['354']);
	await connection.command(
		buildSmtpPayload(envelope.fromHeader, { ...message, to: envelope.toHeader }),
		['250'],
	);
	connection.quit();
}

async function defaultSmtpTransport(config: SmtpConfig, message: MailMessage): Promise<void> {
	const snapshot = snapshotSmtpConfig(config);

	const envelope = smtpEnvelope(snapshot, message);

	message.signal?.throwIfAborted();
	const connection = createSmtpConnection(snapshot, message.signal);

	try {
		await connection.connect();
		await negotiateSmtp(connection, snapshot);
		await sendSmtpMessage(connection, envelope, message);
	} finally {
		connection.close();
	}
}

export type { SmtpTransport };
export { defaultSmtpTransport };
