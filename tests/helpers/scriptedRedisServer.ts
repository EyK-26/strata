/**
 * Minimal RESP peer for controlling Redis replies and delivery order in protocol tests.
 * Each parsed command is answered by `reply`, which returns
 * raw RESP text (or `undefined` to reply later through the supplied callback).
 */
interface ScriptedRedisServer {
	readonly url: string;
	readonly commands: string[][];
	/** Connections accepted so far, and how many of them have closed. */
	readonly connections: { readonly opened: number; readonly closed: number };
	/** Drops every open connection, as a crashed server or a cut network would. */
	disconnect(): void;
	stop(): void;
}

type ScriptedReply = (command: string[], respond: (reply: string) => void) => string | undefined;

const HELLO_REPLY = '%1\r\n+server\r\n+redis\r\n';

function parseCommands(buffer: string): { commands: string[][]; rest: string } {
	const commands: string[][] = [];

	let offset = 0;

	while (offset < buffer.length) {
		const header = buffer.indexOf('\r\n', offset);

		if (header < 0 || buffer[offset] !== '*') {
			break;
		}

		const count = Number(buffer.slice(offset + 1, header));

		let cursor = header + 2;

		const parts: string[] = [];

		for (let index = 0; index < count; index++) {
			const lengthEnd = buffer.indexOf('\r\n', cursor);

			if (lengthEnd < 0) {
				return { commands, rest: buffer.slice(offset) };
			}

			const length = Number(buffer.slice(cursor + 1, lengthEnd));

			const start = lengthEnd + 2;

			if (buffer.length < start + length + 2) {
				return { commands, rest: buffer.slice(offset) };
			}

			parts.push(buffer.slice(start, start + length));
			cursor = start + length + 2;
		}

		commands.push(parts);
		offset = cursor;
	}

	return { commands, rest: buffer.slice(offset) };
}

function startScriptedRedis(reply: ScriptedReply): ScriptedRedisServer {
	const commands: string[][] = [];

	const connections = { opened: 0, closed: 0 };

	const sockets = new Set<Bun.Socket<{ pending: string }>>();

	const server = Bun.listen<{ pending: string }>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				socket.data = { pending: '' };
				connections.opened++;
				sockets.add(socket);
			},
			close(socket) {
				if (sockets.delete(socket)) {
					connections.closed++;
				}
			},
			data(socket, data) {
				const parsed = parseCommands(socket.data.pending + data.toString());

				socket.data.pending = parsed.rest;
				for (const command of parsed.commands) {
					commands.push(command);

					const answer =
						command[0]?.toUpperCase() === 'HELLO'
							? HELLO_REPLY
							: reply(command, (value) => {
									socket.write(value);
								});

					if (answer !== undefined) {
						socket.write(answer);
					}
				}
			},
		},
	});

	return {
		url: `redis://127.0.0.1:${server.port}`,
		commands,
		connections,
		disconnect: () => {
			for (const socket of sockets) {
				socket.terminate();
			}
		},
		stop: () => server.stop(true),
	};
}

export type { ScriptedRedisServer, ScriptedReply };
export { parseCommands, startScriptedRedis };
