import { expect, test } from 'bun:test';

import type { MailMessage, SmtpConfig } from '@getstrata/core/mail/mailer';
import { defaultSmtpTransport } from '@getstrata/core/mail/mailer';
import type { Socket } from 'bun';

/**
 * A loopback SMTP peer that answers the greeting and EHLO with fixed raw replies, so the
 * native transport's reply-parsing limits can be exercised over a real socket.
 */
function rawPeer(replies: { greeting: string; ehlo?: string | readonly string[] }) {
	const sockets = new Set<Socket<undefined>>();

	const commands: string[] = [];

	let connections = 0;

	const server = Bun.listen<undefined>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				connections += 1;
				sockets.add(socket);
				socket.write(replies.greeting);
			},
			close(socket) {
				sockets.delete(socket);
			},
			error() {},
			data(socket, bytes) {
				for (const line of bytes.toString().split('\r\n').filter(Boolean)) {
					commands.push(line);

					if (line.startsWith('EHLO') && replies.ehlo !== undefined) {
						if (typeof replies.ehlo === 'string') {
							socket.write(replies.ehlo);
						} else {
							const chunks = replies.ehlo;

							void (async () => {
								for (const chunk of chunks) {
									if (!sockets.has(socket) || socket.write(chunk) < 0) {
										return;
									}

									await Bun.sleep(10);
								}
							})().catch(() => {});
						}
					}
				}
			},
		},
	});

	const config: SmtpConfig = {
		host: '127.0.0.1',
		port: server.port,
		secure: false,
		allowInsecureLocal: true,
		from: 'sender@example.test',
		timeoutMs: 2000,
	};

	return {
		config,
		commands,
		sockets,
		connections: () => connections,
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
	subject: 'Synthetic SMTP peer failure',
	body: 'Synthetic body',
};

async function waitFor(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 1000;

	while (!condition() && Date.now() < deadline) {
		await Bun.sleep(5);
	}

	expect(condition()).toBe(true);
}

async function sendError(config: SmtpConfig, overrides: Partial<MailMessage> = {}) {
	return defaultSmtpTransport(config, { ...message, ...overrides }).catch((error) => error);
}

test('a malformed line pipelined after the greeting stops the session before EHLO is written', async () => {
	const peer = rawPeer({ greeting: '220 ready\r\nnot smtp\r\n' });

	try {
		const error = await sendError(peer.config);

		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe('Malformed SMTP reply.');
		expect(peer.commands).toEqual([]);
		await waitFor(() => peer.sockets.size === 0);
	} finally {
		peer.close();
	}
});

test('a multiline reply longer than 128 lines is rejected', async () => {
	const peer = rawPeer({
		greeting: '220 ready\r\n',
		ehlo: `${'250-ext\r\n'.repeat(129)}250 done\r\n`,
	});

	try {
		const error = await sendError(peer.config);

		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe('SMTP reply exceeded the line limit.');
		expect(peer.commands.some((line) => line.startsWith('MAIL FROM:'))).toBe(false);
		await waitFor(() => peer.sockets.size === 0);
	} finally {
		peer.close();
	}
});

test('a 128-line multiline reply is still accepted', async () => {
	const peer = rawPeer({
		greeting: '220 ready\r\n',
		ehlo: `${'250-ext\r\n'.repeat(127)}250 done\r\n`,
	});

	try {
		// The peer goes silent after EHLO, so reaching MAIL FROM proves the reply was accepted.
		const error = await sendError({ ...peer.config, timeoutMs: 300 });

		expect(error.name).toBe('TimeoutError');
		expect(peer.commands).toContain('MAIL FROM:<sender@example.test>');
	} finally {
		peer.close();
	}
});

test('a peer flooding unsolicited replies is cut off at the buffered reply limit', async () => {
	const peer = rawPeer({ greeting: '220 flood\r\n'.repeat(40) });

	try {
		const error = await sendError(peer.config);

		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe('Too many buffered SMTP replies.');
		await waitFor(() => peer.sockets.size === 0);
	} finally {
		peer.close();
	}
});

test('replies that arrive ahead of the command are queued for it', async () => {
	// Greeting and EHLO reply arrive in one chunk; the queued 250 must satisfy the EHLO read.
	const peer = rawPeer({ greeting: '220 ready\r\n250 pipelined\r\n' });

	try {
		const error = await sendError({ ...peer.config, timeoutMs: 300 });

		expect(error.name).toBe('TimeoutError');
		expect(peer.commands).toContain('MAIL FROM:<sender@example.test>');
	} finally {
		peer.close();
	}
});

test('a signal that reports aborted without throwing still cancels and closes the late socket', async () => {
	const peer = rawPeer({ greeting: '220 ready\r\n' });

	const controller = new AbortController();

	const reason = new Error('Synthetic polyfilled cancellation');

	controller.abort(reason);
	// A polyfilled or cross-realm signal can expose `aborted` without a throwing throwIfAborted().
	Object.defineProperty(controller.signal, 'throwIfAborted', { value: () => {} });

	try {
		expect(await sendError(peer.config, { signal: controller.signal })).toBe(reason);
		await waitFor(() => peer.connections() === 1);
		await waitFor(() => peer.sockets.size === 0);
		expect(peer.commands).toEqual([]);
	} finally {
		peer.close();
	}
});

for (const oversized of [false, true]) {
	test('fragmented multiline replies enforce the cumulative byte limit: ' + oversized, async () => {
		const continuation = '250-' + 'x'.repeat(1018) + '\r\n';

		const terminal = '250 ' + 'x'.repeat(1018) + '\r\n';

		const peer = rawPeer({
			greeting: '220 ready\r\n',
			ehlo: oversized
				? [...Array(16).fill(continuation), '250 done\r\n']
				: [...Array(15).fill(continuation), terminal],
		});

		try {
			const error = await sendError({ ...peer.config, timeoutMs: 1000 });

			if (oversized) {
				expect(error.message).toBe('SMTP response exceeded the buffer limit.');
				expect(peer.commands.some((line) => line.startsWith('MAIL FROM:'))).toBe(false);
			} else {
				expect(error.name).toBe('TimeoutError');
				expect(peer.commands).toContain('MAIL FROM:<sender@example.test>');
			}

			await waitFor(() => peer.sockets.size === 0);
		} finally {
			peer.close();
		}
	});
}
