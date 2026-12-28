import { RedisClient } from 'bun';

import { parseCommands } from './scriptedRedisServer';

interface FullRedis {
	/** The address of a Redis whose memory is full for whoever connects here. */
	readonly url: string;
	stop(): void;
}

const encode = (command: readonly string[]) =>
	`*${command.length}\r\n${command.map((part) => `$${part.length}\r\n${part}\r\n`).join('')}`;

/**
 * The Redis at `url` with its memory limit reached, for the clients of the returned address only:
 * tests share one Redis, and a limit on it would refuse the writes of every other. Each command
 * goes on in one write with the statements that set and lift the limit around it. Redis runs what
 * it has read from one connection before it reads another, so nobody else meets the limit.
 */
async function startFullRedis(url: string): Promise<FullRedis> {
	const administrator = new RedisClient(url);

	const setting = async (name: string) =>
		String(Object.values(Object(await administrator.send('CONFIG', ['GET', name])))[0]);

	const limit = await setting('maxmemory');

	const policy = await setting('maxmemory-policy');

	administrator.close();

	if (policy !== 'noeviction') {
		throw new Error(`A full Redis would evict the keys of other tests (${policy}).`);
	}

	const { hostname, port } = new URL(url);

	/** Ends a reply: no other reply holds it. */
	const mark = crypto.randomUUID();

	const ended = `$${mark.length}\r\n${mark}\r\n`;

	const settled = '+OK\r\n';

	const limited = (command: string[]) =>
		// The greeting signs in, and no limit applies to it.
		command[0] === 'HELLO'
			? { request: [command], before: '', after: ended }
			: {
					request: [
						['CONFIG', 'SET', 'maxmemory', '1'],
						command,
						['CONFIG', 'SET', 'maxmemory', limit],
					],
					before: settled,
					after: settled + ended,
				};

	const server = Bun.listen<{ received: string; read(data: Buffer): void; end(): void }>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(client) {
				const waiting: string[][] = [];

				let current: ReturnType<typeof limited> | undefined;

				let reply = '';

				const upstream = Bun.connect({
					hostname,
					port: Number(port || 6379),
					socket: {
						data(socket, data) {
							reply += data.toString('latin1');

							if (current && reply.endsWith(current.after)) {
								client.write(
									Buffer.from(reply.slice(current.before.length, -current.after.length), 'latin1'),
								);
								current = undefined;
								next(socket);
							}
						},
						close: () => void client.end(),
					},
				});

				const next = (socket: Awaited<typeof upstream>) => {
					const command = current ? undefined : waiting.shift();

					if (command) {
						current = limited(command);
						reply = '';
						socket.write(
							Buffer.from([...current.request, ['ECHO', mark]].map(encode).join(''), 'latin1'),
						);
					}
				};

				client.data = {
					received: '',
					read(data) {
						const { commands, rest } = parseCommands(this.received + data.toString('latin1'));

						this.received = rest;
						waiting.push(...commands);
						void upstream.then(next);
					},
					end: () => void upstream.then((socket) => socket.end()),
				};
			},
			data: (client, data) => client.data.read(data),
			close: (client) => client.data.end(),
		},
	});

	const address = new URL(url);

	address.host = `127.0.0.1:${server.port}`;

	return { url: address.href, stop: () => server.stop(true) };
}

export { startFullRedis };
