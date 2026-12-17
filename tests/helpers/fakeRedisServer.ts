import type { TCPSocketListener } from 'bun';

/** A RESP server that answers every command with a HELLO reply naming `version`. */
export function startFakeRedisServer(version: string): {
	readonly url: string;
	readonly commands: string[];
	stop(): void;
} {
	const commands: string[] = [];

	const fields = [
		['server', '+redis'],
		['version', `+${version}`],
		['proto', ':3'],
		['id', ':1'],
		['mode', '+standalone'],
		['role', '+master'],
		['modules', '*0'],
	];

	const hello = `%${fields.length}\r\n${fields.map(([key, value]) => `+${key}\r\n${value}\r\n`).join('')}`;

	const server: TCPSocketListener = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			data(socket, data) {
				// Each command is a RESP array; its first bulk string is the command name.
				for (const match of data.toString().matchAll(/\*\d+\r\n\$\d+\r\n([^\r]+)\r\n/g)) {
					commands.push(String(match[1]).toUpperCase());
					socket.write(hello);
				}
			},
		},
	});

	return {
		url: `redis://127.0.0.1:${server.port}`,
		commands,
		stop: () => server.stop(true),
	};
}
