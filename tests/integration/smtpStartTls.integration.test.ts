import { afterAll, beforeAll, expect, test } from 'bun:test';

import { defaultSmtpTransport } from '@getstrata/core/mail/mailer';
import type { Socket, SocketHandler } from 'bun';

import { createSmtpCertificate } from '../helpers/smtpCertificate';

type PeerState = { buffer: string; data: boolean; auth: number; upgraded: boolean };

type Mode =
	| 'upgrade'
	| 'absent'
	| 'reject'
	| 'stall'
	| 'drop'
	| 'inject'
	| 'malformed-upgrade'
	| 'silent-upgrade';

let certificate: Awaited<ReturnType<typeof createSmtpCertificate>> | undefined;

beforeAll(async () => {
	certificate = await createSmtpCertificate();
});

afterAll(async () => {
	await certificate?.close();
});

function peer(mode: Mode = 'upgrade') {
	if (!certificate) {
		throw new Error('Missing local SMTP certificate.');
	}

	const tls = { key: certificate.key, cert: certificate.cert };

	const sockets = new Set<Socket<PeerState>>();

	const plainCommands: string[] = [];

	const secureCommands: string[] = [];

	const messages: string[] = [];

	const secureHandlers: SocketHandler<PeerState> = {
		open(socket) {
			sockets.add(socket);
		},
		data(socket, bytes) {
			receive(socket, bytes, true);
		},
		close(socket) {
			sockets.delete(socket);
		},
		error() {},
	};

	function receive(socket: Socket<PeerState>, bytes: Buffer, encrypted: boolean) {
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
			(encrypted ? secureCommands : plainCommands).push(line);

			if (line.startsWith('EHLO')) {
				socket.write(
					!encrypted && mode !== 'absent'
						? '250-fixture\r\n250-STARTTLS\r\n250 AUTH LOGIN\r\n'
						: '250-fixture\r\n250 AUTH LOGIN\r\n',
				);
			} else if (line === 'STARTTLS') {
				if (mode === 'silent-upgrade') {
					return;
				}

				if (mode === 'malformed-upgrade') {
					socket.write('220 upgrade\r\nnot an SMTP reply\r\n');

					return;
				}

				if (mode === 'reject') {
					socket.write('454 TLS unavailable\r\n');

					return;
				}

				if (mode === 'inject') {
					socket.write('220 upgrade\r\n250 forged acceptance\r\n');

					return;
				}

				if (mode === 'drop') {
					socket.end('220 upgrade\r\n');

					return;
				}

				socket.write('220 upgrade\r\n');
				socket.data.upgraded = true;

				if (mode === 'stall') {
					return;
				}

				const options = { tls, data: socket.data, isServer: true, socket: secureHandlers };

				const [raw, secure] = socket.upgradeTLS(options);

				sockets.delete(socket);
				sockets.add(raw);
				sockets.add(secure);

				return;
			} else if (line === 'AUTH LOGIN') {
				socket.data.auth = 1;
				socket.write('334 username\r\n');
			} else if (socket.data.auth === 1) {
				socket.data.auth = 2;
				socket.write('334 password\r\n');
			} else if (socket.data.auth === 2) {
				socket.data.auth = 0;
				socket.write('235 authenticated\r\n');
			} else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:')) {
				socket.write('250 ok\r\n');
			} else if (line === 'DATA') {
				socket.data.data = true;
				socket.write('354 proceed\r\n');

				return;
			} else if (line === 'QUIT') {
				socket.end('221 bye\r\n');
			}
		}
	}

	const server = Bun.listen<PeerState>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				socket.data = { buffer: '', data: false, auth: 0, upgraded: false };
				sockets.add(socket);
				socket.write('220 fixture ready\r\n');
			},
			data(socket, bytes) {
				if (!socket.data.upgraded) {
					receive(socket, bytes, false);
				}
			},
			close(socket) {
				sockets.delete(socket);
			},
			error() {},
		},
	});

	return {
		config: {
			host: 'localhost',
			port: server.port,
			from: 'sender@example.test',
			secure: false,
			timeoutMs: 2000,
			username: 'synthetic-user',
			password: 'synthetic-password',
			tls: { ca: certificate.cert },
		},
		plainCommands,
		secureCommands,
		messages,
		async closed() {
			const deadline = Date.now() + 1000;

			while (sockets.size && Date.now() < deadline) {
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

const message = { to: 'recipient@example.test', subject: 'Synthetic', body: 'Local fixture body' };

test('SMTP verifies STARTTLS and repeats EHLO before AUTH or delivery', async () => {
	const server = peer();

	try {
		await defaultSmtpTransport(server.config, message);
		expect(server.plainCommands).toEqual(['EHLO strata.local', 'STARTTLS']);
		expect(server.secureCommands.slice(0, 4)).toEqual([
			'EHLO strata.local',
			'AUTH LOGIN',
			Buffer.from('synthetic-user').toString('base64'),
			Buffer.from('synthetic-password').toString('base64'),
		]);
		expect(server.messages).toHaveLength(1);
		expect(server.messages[0]).toContain(message.body);
		await server.closed();
	} finally {
		server.close();
	}
});

const startTlsRefusals = {
	absent: /^SMTP server must advertise STARTTLS\.$/,
	reject: /^Unexpected SMTP response code: 454$/,
	inject: /^Unexpected plaintext data at the STARTTLS boundary\.$/,
	drop: /closed before the send completed|TLS verification failed/,
} as const;

for (const [mode, refusal] of Object.entries(startTlsRefusals) as [
	keyof typeof startTlsRefusals,
	RegExp,
][]) {
	test(`SMTP refuses STARTTLS ${mode} without sending credentials or DATA`, async () => {
		const server = peer(mode);

		try {
			await expect(defaultSmtpTransport(server.config, message)).rejects.toThrow(refusal);
			expect(
				server.plainCommands.every((line) => line.startsWith('EHLO ') || line === 'STARTTLS'),
			).toBe(true);
			expect(server.secureCommands).toEqual([]);
			expect(server.messages).toEqual([]);
			await server.closed();
		} finally {
			server.close();
		}
	});
}

for (const trust of ['untrusted', 'wrong-name'] as const) {
	test(`SMTP rejects STARTTLS ${trust} certificates before AUTH`, async () => {
		const server = peer();

		try {
			const tls =
				trust === 'untrusted'
					? undefined
					: { ...server.config.tls, serverName: 'wrong.example.test' };

			await expect(defaultSmtpTransport({ ...server.config, tls }, message)).rejects.toThrow();
			expect(server.plainCommands).toEqual(['EHLO strata.local', 'STARTTLS']);
			expect(server.secureCommands).toEqual([]);
			expect(server.messages).toEqual([]);
			await server.closed();
		} finally {
			server.close();
		}
	});
}

test('the send deadline covers stalled STARTTLS and closes the socket', async () => {
	const server = peer('stall');

	try {
		const error = await defaultSmtpTransport({ ...server.config, timeoutMs: 100 }, message).catch(
			(error) => error,
		);

		expect(error.name).toBe('TimeoutError');
		expect(server.plainCommands.slice(0, 2)).toEqual(['EHLO strata.local', 'STARTTLS']);
		expect(server.messages).toEqual([]);
		await server.closed();
	} finally {
		server.close();
	}
});

test('caller cancellation during STARTTLS preserves the reason and closes the socket', async () => {
	const server = peer('stall');

	const controller = new AbortController();

	try {
		const sending = defaultSmtpTransport(server.config, { ...message, signal: controller.signal });

		const deadline = Date.now() + 1000;

		while (!server.plainCommands.includes('STARTTLS') && Date.now() < deadline) {
			await Bun.sleep(5);
		}

		expect(server.plainCommands).toContain('STARTTLS');
		const reason = new Error('Synthetic STARTTLS cancellation');

		controller.abort(reason);
		expect(await sending.catch((error) => error)).toBe(reason);
		expect(server.messages).toEqual([]);
		await server.closed();
	} finally {
		server.close();
	}
});

test('upgraded SMTP drains encrypted DATA writes without truncating the body', async () => {
	const server = peer();

	const body = `${'x'.repeat(1024 * 1024)}END-OF-SYNTHETIC-BODY`;

	try {
		await defaultSmtpTransport({ ...server.config, timeoutMs: 10000 }, { ...message, body });
		expect(server.messages).toHaveLength(1);
		const encoded = server.messages[0]?.split('\r\n\r\n')[1];

		expect(encoded).toBeDefined();
		expect(Buffer.from(encoded ?? '', 'base64').toString('utf8')).toBe(body);
		await server.closed();
	} finally {
		server.close();
	}
}, 15000);

test('a malformed reply after STARTTLS acknowledgement preserves the protocol error', async () => {
	const server = peer('malformed-upgrade');

	try {
		const error = await defaultSmtpTransport(server.config, message).catch((error) => error);

		expect(error.message).toBe('Malformed SMTP reply.');
		expect(server.plainCommands).toEqual(['EHLO strata.local', 'STARTTLS']);
		expect(server.secureCommands).toEqual([]);
		expect(server.messages).toEqual([]);
		await server.closed();
	} finally {
		server.close();
	}
});

test('cancellation before STARTTLS acknowledgement preserves the caller reason', async () => {
	const server = peer('silent-upgrade');

	const controller = new AbortController();

	try {
		const sending = defaultSmtpTransport(server.config, { ...message, signal: controller.signal });

		const deadline = Date.now() + 1000;

		while (!server.plainCommands.includes('STARTTLS') && Date.now() < deadline) {
			await Bun.sleep(5);
		}

		expect(server.plainCommands).toContain('STARTTLS');
		const reason = new Error('Synthetic cancellation before STARTTLS acknowledgement');

		controller.abort(reason);
		expect(await sending.catch((error) => error)).toBe(reason);
		expect(server.secureCommands).toEqual([]);
		expect(server.messages).toEqual([]);
		await server.closed();
	} finally {
		server.close();
	}
});
