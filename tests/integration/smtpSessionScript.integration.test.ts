import { expect, test } from 'bun:test';

import * as mailer from '@getstrata/core/mail/mailer';
import {
	defaultSmtpTransport,
	type SmtpConfig,
	transportErrorCodes,
} from '@getstrata/core/mail/mailer';
import type { Socket } from 'bun';

type Session = { buffer: string; data: boolean };

/** A plaintext loopback relay that records every command and answers RCPT with a given reply. */
function relay(rcptReply = '250 recipient') {
	const commands: string[] = [];

	const messages: string[] = [];

	const sockets = new Set<Socket<Session>>();

	let connections = 0;

	const server = Bun.listen<Session>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				connections++;
				socket.data = { buffer: '', data: false };
				sockets.add(socket);
				socket.write('220 fixture ready\r\n');
			},
			close(socket) {
				sockets.delete(socket);
			},
			error() {},
			data(socket, bytes) {
				socket.data.buffer += bytes.toString();

				if (socket.data.data) {
					const end = socket.data.buffer.indexOf('\r\n.\r\n');

					if (end < 0) {
						return;
					}

					messages.push(socket.data.buffer.slice(0, end));
					socket.data.buffer = socket.data.buffer.slice(end + 5);
					socket.data.data = false;
					socket.write('250 accepted\r\n');
				}

				while (socket.data.buffer.includes('\r\n')) {
					const end = socket.data.buffer.indexOf('\r\n');

					const line = socket.data.buffer.slice(0, end);

					socket.data.buffer = socket.data.buffer.slice(end + 2);
					commands.push(line);

					if (line.startsWith('EHLO')) {
						socket.write('250-fixture\r\n250 8BITMIME\r\n');
					} else if (line.startsWith('MAIL FROM:')) {
						socket.write('250 sender\r\n');
					} else if (line.startsWith('RCPT TO:')) {
						socket.write(`${rcptReply}\r\n`);
					} else if (line === 'DATA') {
						socket.data.data = true;
						socket.write('354 proceed\r\n');

						return;
					} else if (line === 'QUIT') {
						socket.end('221 bye\r\n');
					}
				}
			},
		},
	});

	const config: SmtpConfig = {
		host: 'localhost',
		port: server.port,
		secure: false,
		allowInsecureLocal: true,
		from: 'sender@example.test',
		timeoutMs: 1000,
	};

	return {
		config,
		commands,
		messages,
		connections: () => connections,
		/** Resolves once the transport has closed every socket it opened. */
		async closed() {
			const deadline = Date.now() + 1000;

			while (sockets.size > 0 && Date.now() < deadline) {
				await Bun.sleep(5);
			}

			expect(sockets.size).toBe(0);
		},
		close() {
			for (const socket of sockets) {
				socket.terminate();
			}

			server.stop(true);
		},
	};
}

const message = { to: 'recipient@example.test', subject: 'Synthetic', body: 'Session body' };

test('the mailer subpath keeps its public exports', () => {
	expect(Object.keys(mailer).sort()).toEqual([
		'CORE_MAIL_TOKEN',
		'LogMailDriver',
		'MAIL_DRIVERS',
		'MailDeliveryUnavailableError',
		'Mailer',
		'SmtpMailDriver',
		'assertSafeSmtpAddress',
		'assertSafeSmtpField',
		'buildSmtpPayload',
		'createMailDriver',
		'defaultSmtpTransport',
		'mailEnvSchema',
		'redactMailBody',
		'resolveSmtpConfig',
		'smtpEnvelopeAddress',
		'snapshotSmtpConfig',
		'transportErrorCodes',
	]);
});

test('explicit delivery errors retain only safe transport codes from the provider', () => {
	const failure = Object.assign(new Error('private upstream text'), {
		code: 'SMTP_CONNECTION_FAILED',
		cause: { code: 'ECONNREFUSED', cause: { code: 'private-provider-code' } },
	});

	const error = new mailer.MailDeliveryUnavailableError(failure);

	expect(error.message).toBe('Mail delivery is unavailable. Try again later.');
	expect(error.codes).toEqual(['SMTP_CONNECTION_FAILED', 'ECONNREFUSED']);
	expect(error.cause).toBeUndefined();
	expect(JSON.stringify(error)).not.toContain('private');
});

test('a plaintext loopback session sends exactly EHLO, envelope, DATA and QUIT', async () => {
	const server = relay();

	try {
		await defaultSmtpTransport(server.config, message);
		await server.closed();
		expect(server.commands).toEqual([
			'EHLO strata.local',
			'MAIL FROM:<sender@example.test>',
			'RCPT TO:<recipient@example.test>',
			'DATA',
			'QUIT',
		]);
		expect(server.messages).toHaveLength(1);
		expect(server.messages[0]).toContain('Session body');
	} finally {
		server.close();
	}
});

test('a 251 forwarding reply to RCPT is accepted as delivery', async () => {
	const server = relay('251 user not local; will forward');

	try {
		await defaultSmtpTransport(server.config, message);
		expect(server.messages).toHaveLength(1);
		await server.closed();
	} finally {
		server.close();
	}
});

test('envelope addresses at the SMTP path limits are sent; longer ones fail before connecting', async () => {
	const server = relay();

	const localPart = 'l'.repeat(64);

	const longDomain = `${'d'.repeat(63)}.${'e'.repeat(63)}.${'f'.repeat(63)}.${'g'.repeat(57)}.test`;

	try {
		await defaultSmtpTransport(server.config, { ...message, to: `${localPart}@example.test` });
		expect(server.commands).toContain(`RCPT TO:<${localPart}@example.test>`);
		const connections = server.connections();

		for (const to of [`${localPart}l@example.test`, `x@${longDomain}`]) {
			await expect(defaultSmtpTransport(server.config, { ...message, to })).rejects.toThrow(
				new RangeError('SMTP envelope address exceeds the path/local-part length limit.'),
			);
		}

		await expect(
			defaultSmtpTransport({ ...server.config, from: `${localPart}l@example.test` }, message),
		).rejects.toThrow(RangeError);
		expect(server.connections()).toBe(connections);
	} finally {
		server.close();
	}
});

test('a refused connection rejects with the typed connection failure code', async () => {
	const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const port = probe.port;

	probe.stop(true);
	const error = await defaultSmtpTransport(
		{ host: 'localhost', port, secure: false, allowInsecureLocal: true, from: 'a@example.test' },
		message,
	).catch((failure: unknown) => failure);

	expect(error).toBeInstanceOf(Error);
	expect(error).toHaveProperty('message', 'SMTP connection failed.');
	expect(transportErrorCodes(error)).toEqual(['SMTP_CONNECTION_FAILED', 'ECONNREFUSED']);
});
