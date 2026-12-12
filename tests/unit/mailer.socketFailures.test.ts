import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { defaultSmtpTransport } from '@getstrata/core/mail/mailer';

/**
 * Socket-level failures that a real loopback peer cannot produce on demand (an OS socket
 * error, a write refused by the kernel, a throwing write during QUIT). The network socket is
 * the external boundary, so `Bun.connect` is replaced with a scripted SMTP peer.
 */
interface ScriptedSocket {
	written: string[];
	ended: boolean;
	terminated: boolean;
	write(bytes: Uint8Array | string): number;
	end(): void;
	terminate(): void;
}

type Handler = {
	open?(socket: ScriptedSocket): void;
	data?(socket: ScriptedSocket, chunk: Buffer): void;
	error?(socket: ScriptedSocket, error: Error): void;
};

function scriptedPeer(behaviour: {
	onCommand?: (command: string, socket: ScriptedSocket, handler: Handler) => number | undefined;
}) {
	let handler: Handler = {};

	let dataMode = false;

	const reply = (socket: ScriptedSocket, text: string) => {
		setTimeout(() => handler.data?.(socket, Buffer.from(text)), 0);
	};

	const socket: ScriptedSocket = {
		written: [],
		ended: false,
		terminated: false,
		write(bytes) {
			const text = typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8');

			const override = behaviour.onCommand?.(text, socket, handler);

			if (override !== undefined) {
				return override;
			}

			socket.written.push(text);

			if (dataMode) {
				dataMode = false;
				reply(socket, '250 accepted\r\n');
			} else if (text.startsWith('DATA')) {
				dataMode = true;
				reply(socket, '354 proceed\r\n');
			} else if (!text.startsWith('QUIT')) {
				reply(socket, '250 ok\r\n');
			}

			return Buffer.byteLength(text);
		},
		end() {
			socket.ended = true;
		},
		terminate() {
			socket.terminated = true;
		},
	};

	const connect = spyOn(Bun, 'connect').mockImplementation(((options: { socket: Handler }) => {
		handler = options.socket;
		handler.open?.(socket);
		reply(socket, '220 scripted\r\n');

		return Promise.resolve(socket);
	}) as unknown as typeof Bun.connect);

	return { socket, connect };
}

const config = {
	host: '127.0.0.1',
	port: 2525,
	secure: false,
	allowInsecureLocal: true,
	from: 'sender@example.test',
	timeoutMs: 1000,
};

const message = { to: 'recipient@example.test', subject: 'Scripted', body: 'Scripted body' };

let restore: (() => void) | undefined;

afterEach(() => {
	restore?.();
	restore = undefined;
});

describe('defaultSmtpTransport socket failures', () => {
	test('a socket error rejects the send and terminates the connection', async () => {
		const peer = scriptedPeer({
			onCommand(command, socket, handler) {
				if (command.startsWith('EHLO')) {
					setTimeout(() => handler.error?.(socket, new Error('ECONNRESET')), 0);

					return Buffer.byteLength(command);
				}

				return undefined;
			},
		});

		restore = () => peer.connect.mockRestore();

		await expect(defaultSmtpTransport(config, message)).rejects.toThrow('SMTP socket failed.');
		expect(peer.socket.terminated).toBe(true);
		expect(peer.socket.ended).toBe(true);
	});

	test('a write the socket refuses rejects instead of being treated as sent', async () => {
		const peer = scriptedPeer({
			onCommand: (command) => (command.startsWith('MAIL FROM:') ? -1 : undefined),
		});

		restore = () => peer.connect.mockRestore();

		await expect(defaultSmtpTransport(config, message)).rejects.toThrow(
			'SMTP socket write failed.',
		);
		expect(peer.socket.written.some((line) => line.startsWith('RCPT TO:'))).toBe(false);
		expect(peer.socket.ended).toBe(true);
	});

	test('a QUIT write that throws after DATA acceptance keeps the send successful', async () => {
		const peer = scriptedPeer({
			onCommand(command) {
				if (command.startsWith('QUIT')) {
					throw new Error('socket already closed');
				}

				return undefined;
			},
		});

		restore = () => peer.connect.mockRestore();

		await defaultSmtpTransport(config, message);
		expect(peer.socket.written.some((line) => line.includes('Scripted body'))).toBe(true);
		expect(peer.socket.ended).toBe(true);
	});
});
