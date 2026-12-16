import { expect, test } from 'bun:test';

import type { SmtpConfig } from '@getstrata/core/mail/mailer';
import {
	CORE_MAIL_TOKEN,
	defaultSmtpTransport,
	resolveSmtpConfig,
	transportErrorCodes,
} from '@getstrata/core/mail/mailer';
import { createApplication } from '@getstrata/core/runtime/application';
import type { Socket, TLSOptions } from 'bun';

import { createMailBindings } from '../../src/bootstrap/providers/mail';
import { createSmtpCertificate } from '../helpers/smtpCertificate';

type Mode =
	| 'normal'
	| 'close-greeting'
	| 'close-ehlo'
	| 'close-data'
	| 'silent-greeting'
	| 'silent-data'
	| 'accepted-close'
	| 'accepted-quit-stall'
	| 'reject'
	| 'reject-temporary'
	| 'reject-auth'
	| 'unexpected-reply'
	| 'oversized'
	| 'unicode-oversized'
	| 'malformed';

function fixture(mode: Mode, tls?: TLSOptions) {
	const sockets = new Set<Socket<{ buffer: string; data: boolean; auth: number }>>();

	const messages: string[] = [];

	const commands: string[] = [];

	const server = Bun.listen<{ buffer: string; data: boolean; auth: number }>({
		hostname: '127.0.0.1',
		port: 0,
		...(tls ? { tls } : {}),
		socket: {
			open(socket) {
				socket.data = { buffer: '', data: false, auth: 0 };
				sockets.add(socket);

				if (mode === 'close-greeting') {
					socket.end();

					return;
				}

				if (mode === 'silent-greeting') {
					return;
				}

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

					if (mode === 'close-data') {
						socket.end();

						return;
					}

					if (mode === 'silent-data') {
						return;
					}

					if (mode === 'accepted-close') {
						socket.end('250 accepted\r\n');

						return;
					}

					socket.write('250 accepted\r\n');
				}

				while (socket.data.buffer.includes('\r\n')) {
					const end = socket.data.buffer.indexOf('\r\n');

					const line = socket.data.buffer.slice(0, end);

					socket.data.buffer = socket.data.buffer.slice(end + 2);
					commands.push(line);

					if (line.startsWith('EHLO')) {
						if (mode === 'close-ehlo') {
							socket.end();

							return;
						}

						if (mode === 'oversized') {
							socket.write(`250-${'x'.repeat(17000)}`);

							return;
						}

						if (mode === 'unicode-oversized') {
							socket.write(`250-${'🛒'.repeat(5000)}`);

							return;
						}

						if (mode === 'malformed') {
							socket.write('250-first\r\n550 mismatched\r\n');

							return;
						}

						socket.write(
							mode === 'unexpected-reply'
								? '220 unexpected\r\n'
								: '250-fixture\r\n250 AUTH LOGIN\r\n',
						);
					} else if (line === 'AUTH LOGIN') {
						socket.data.auth = 1;
						socket.write('334 username\r\n');
					} else if (socket.data.auth === 1) {
						socket.data.auth = 2;
						socket.write('334 password\r\n');
					} else if (socket.data.auth === 2) {
						socket.data.auth = 0;
						socket.write(
							mode === 'reject-auth'
								? '535 synthetic-secret-is-not-for-logs\r\n'
								: '235 authenticated\r\n',
						);
					} else if (line.startsWith('MAIL FROM:')) {
						socket.write('250 sender\r\n');
					} else if (line.startsWith('RCPT TO:')) {
						const reply =
							mode === 'reject'
								? '550 synthetic-secret-is-not-for-logs'
								: mode === 'reject-temporary'
									? '450 synthetic-secret-is-not-for-logs'
									: '250 recipient';

						socket.write(`${reply}\r\n`);
					} else if (line === 'DATA') {
						socket.data.data = true;
						socket.write('354 proceed\r\n');

						return;
					} else if (line === 'QUIT' && mode !== 'accepted-quit-stall') {
						socket.end('221 bye\r\n');
					}
				}
			},
		},
	});

	const config: SmtpConfig = {
		host: 'localhost',
		port: server.port,
		secure: Boolean(tls),
		allowInsecureLocal: !tls,
		from: 'sender@example.test',
		timeoutMs: 1000,
	};

	return {
		config,
		messages,
		commands,
		sockets,
		close() {
			for (const socket of sockets) {
				socket.terminate();
			}

			server.stop(true);
		},
	};
}

const message = {
	to: 'recipient@example.test',
	subject: 'Synthetic SMTP fixture',
	body: 'Synthetic body',
};

async function closed(sockets: Set<unknown>) {
	const deadline = Date.now() + 1000;

	while (sockets.size > 0 && Date.now() < deadline) {
		await Bun.sleep(5);
	}

	expect(sockets.size).toBe(0);
}

test('native SMTP immediate greeting, multiline EHLO, AUTH and complete DATA succeed', async () => {
	const certificate = await createSmtpCertificate();

	const server = fixture('normal', { key: certificate.key, cert: certificate.cert });

	try {
		await defaultSmtpTransport(
			{
				...server.config,
				tls: { ca: certificate.cert },
				username: 'synthetic-user',
				password: 'synthetic-password',
			},
			message,
		);
		expect(server.messages).toHaveLength(1);
		expect(server.messages[0]).toContain(message.body);
		expect(server.commands).toContain(Buffer.from('synthetic-user').toString('base64'));
		await closed(server.sockets);
	} finally {
		server.close();
		await certificate.close();
	}
}, 15000);
for (const mode of ['close-greeting', 'close-ehlo', 'close-data'] as const) {
	test(`native SMTP ${mode} rejects instead of hanging`, async () => {
		const server = fixture(mode);

		try {
			await expect(defaultSmtpTransport(server.config, message)).rejects.toThrow(/closed|failed/);
			await closed(server.sockets);
		} finally {
			server.close();
		}
	});
}

for (const mode of ['silent-greeting', 'silent-data'] as const) {
	test(`native SMTP ${mode} has a bounded deadline and closes its socket`, async () => {
		const server = fixture(mode);

		try {
			const error = await defaultSmtpTransport({ ...server.config, timeoutMs: 80 }, message).catch(
				(error) => error,
			);

			expect(error.name).toBe('TimeoutError');
			expect(transportErrorCodes(error)).toEqual(['SMTP_TIMEOUT']);
			await closed(server.sockets);
		} finally {
			server.close();
		}
	});
}

test('native SMTP cancellation preserves the reason and closes active DATA', async () => {
	const server = fixture('silent-data');

	const controller = new AbortController();

	try {
		const send = defaultSmtpTransport(server.config, { ...message, signal: controller.signal });

		const deadline = Date.now() + 1000;

		while (!server.messages.length && Date.now() < deadline) {
			await Bun.sleep(5);
		}

		expect(server.messages).toHaveLength(1);
		const reason = new Error('Synthetic caller cancellation');

		controller.abort(reason);
		expect(await send.catch((error) => error)).toBe(reason);
		await closed(server.sockets);
	} finally {
		server.close();
	}
});
for (const mode of ['accepted-close', 'accepted-quit-stall'] as const) {
	test(`final DATA acceptance stays successful with ${mode}`, async () => {
		const server = fixture(mode);

		try {
			await defaultSmtpTransport(server.config, message);
			expect(server.messages).toHaveLength(1);
			await closed(server.sockets);
		} finally {
			server.close();
		}
	});
}

for (const mode of [
	'reject',
	'reject-temporary',
	'unexpected-reply',
	'oversized',
	'unicode-oversized',
	'malformed',
] as const) {
	test(`native SMTP ${mode} rejects with bounded sanitized protocol errors`, async () => {
		const server = fixture(mode);

		try {
			const error = await defaultSmtpTransport(server.config, message).catch((error) => error);

			expect(error).toBeInstanceOf(Error);
			expect(error.message).not.toContain('synthetic-secret');
			expect(error.name).not.toBe('TimeoutError');
			expect(transportErrorCodes(error)).toEqual(
				mode === 'reject'
					? ['SMTP_REPLY_5XX']
					: mode === 'reject-temporary'
						? ['SMTP_REPLY_4XX']
						: [],
			);
			await closed(server.sockets);
		} finally {
			server.close();
		}
	});
}

test('native SMTP drains partial writes without truncating a large DATA body', async () => {
	const server = fixture('normal');

	const body = `${'x'.repeat(8 * 1024 * 1024)}END-OF-SYNTHETIC-BODY`;

	try {
		await defaultSmtpTransport({ ...server.config, timeoutMs: 10000 }, { ...message, body });
		expect(server.messages).toHaveLength(1);
		const wire = server.messages[0];

		expect(wire).toBeDefined();
		const encoded = wire?.split('\r\n\r\n')[1];

		expect(encoded).toBeDefined();
		expect(Buffer.from(encoded ?? '', 'base64').toString('utf8')).toBe(body);
		expect(wire?.split('\r\n').every((line) => line.length <= 998)).toBe(true);
	} finally {
		server.close();
	}
}, 15000);

test('secure SMTP uses verified implicit TLS and refuses plaintext/untrusted peers', async () => {
	const certificate = await createSmtpCertificate();

	const plain = fixture('normal');

	let secure: ReturnType<typeof fixture> | undefined;

	try {
		secure = fixture('normal', { key: certificate.key, cert: certificate.cert });
		await defaultSmtpTransport({ ...secure.config, tls: { ca: certificate.cert } }, message);
		expect(secure.messages).toHaveLength(1);
		const untrusted = await defaultSmtpTransport(secure.config, message).catch(
			(error: unknown) => error,
		);

		expect(untrusted).toBeInstanceOf(Error);
		expect(transportErrorCodes(untrusted)).toEqual(['SMTP_TLS_VERIFICATION_FAILED']);
		const mismatch = await defaultSmtpTransport(
			{ ...secure.config, tls: { ca: certificate.cert, serverName: 'wrong.example.test' } },
			message,
		).catch((error: unknown) => error);

		expect(mismatch).toBeInstanceOf(Error);
		expect(transportErrorCodes(mismatch)).toEqual(['SMTP_TLS_VERIFICATION_FAILED']);
		await expect(
			defaultSmtpTransport({ ...plain.config, secure: true, allowInsecureLocal: false }, message),
		).rejects.toThrow();
		expect(plain.messages).toHaveLength(0);
		expect(plain.commands.some((command) => command.startsWith('EHLO'))).toBe(false);
	} finally {
		plain.close();
		secure?.close();
		await certificate.close();
	}
}, 15000);

test('native SMTP 535 logs a permanent reply code without the server text', async () => {
	const certificate = await createSmtpCertificate();

	const server = fixture('reject-auth', { key: certificate.key, cert: certificate.cert });

	try {
		const error = await defaultSmtpTransport(
			{
				...server.config,
				username: 'mail-user',
				password: 'mail-password',
				tls: { ca: certificate.cert },
			},
			message,
		).catch((failure: unknown) => failure);

		expect(error).toBeInstanceOf(Error);
		expect(error).toHaveProperty('message', 'Unexpected SMTP response code: 535');
		expect(transportErrorCodes(error)).toEqual(['SMTP_REPLY_5XX']);
		await closed(server.sockets);
	} finally {
		server.close();
		await certificate.close();
	}
});

test('native SMTP DATA cannot terminate early or inject commands from text/HTML', async () => {
	const server = fixture('normal');

	const body = '.\nbefore\r\n.\r\nMAIL FROM:<injected@example.test>\rRSET\n..after';

	const html = '<p>fixture</p>\n.\nRCPT TO:<injected@example.test>';

	try {
		await defaultSmtpTransport(server.config, { ...message, body, html });
		expect(server.messages).toHaveLength(1);
		expect(server.messages[0]).toContain('\r\n..\r\nMAIL FROM:<injected@example.test>');
		expect(server.commands.filter((line) => line.startsWith('MAIL FROM:'))).toEqual([
			'MAIL FROM:<sender@example.test>',
		]);
		expect(server.commands.filter((line) => line.startsWith('RCPT TO:'))).toEqual([
			'RCPT TO:<recipient@example.test>',
		]);
		expect(server.commands).not.toContain('RSET');
	} finally {
		server.close();
	}
});

test('two application SMTP bindings retain independent transports and EHLO after caller/env mutation', async () => {
	const first = fixture('normal'),
		second = fixture('normal');

	const previousEhlo = process.env.MAIL_EHLO;

	const env = {
		MAIL_HOST: '127.0.0.1',
		MAIL_PORT: String(first.config.port),
		MAIL_FROM: 'first@example.test',
		MAIL_EHLO: 'first.local',
		MAIL_ALLOW_INSECURE_LOCAL: 'true',
		APP_ENV: 'test',
	};

	const firstConfig = resolveSmtpConfig(env);

	const mutableConfig = { ...second.config, ehloHost: 'second.local' };

	const one = createApplication({
		providers: [],
		services: createMailBindings({ driver: 'smtp', smtp: firstConfig }),
	});

	const two = createApplication({
		providers: [],
		services: createMailBindings({ driver: 'smtp', smtp: mutableConfig }),
	});

	try {
		env.MAIL_HOST = 'redirected.invalid';
		env.MAIL_PORT = '1';
		env.MAIL_EHLO = 'redirected.local';
		mutableConfig.host = 'redirected.invalid';
		mutableConfig.port = 1;
		mutableConfig.ehloHost = 'redirected.local';
		process.env.MAIL_EHLO = 'ambient-redirect.local';
		await one.start();
		await two.start();
		await one.run((scope) =>
			scope.resolve(CORE_MAIL_TOKEN).send({ ...message, body: 'first body' }),
		);
		await two.run((scope) =>
			scope.resolve(CORE_MAIL_TOKEN).send({ ...message, body: 'second body' }),
		);
		expect(first.messages).toHaveLength(1);
		expect(second.messages).toHaveLength(1);
		expect(first.messages[0]).toContain('first body');
		expect(second.messages[0]).toContain('second body');
		expect(first.commands).toContain('EHLO first.local');
		expect(second.commands).toContain('EHLO second.local');
		expect(first.commands).toContain('MAIL FROM:<first@example.test>');
		expect(second.commands).toContain('MAIL FROM:<sender@example.test>');
	} finally {
		if (previousEhlo === undefined) {
			delete process.env.MAIL_EHLO;
		} else {
			process.env.MAIL_EHLO = previousEhlo;
		}

		await one.stop();
		await two.stop();
		first.close();
		second.close();
	}
});
