/**
 * The auto-imports an editor offers in a project, asked of the TypeScript language server the
 * project has installed, over the Language Server Protocol.
 */
import { join } from 'node:path';

interface AutoImport {
	name: string;
	moduleSpecifier: string;
}

interface Message {
	id?: number;
	method?: string;
	params?: { items?: unknown[] };
	result?: {
		items?: Array<{ data?: { autoImport?: AutoImport } }>;
	};
	error?: { message: string };
}

const HEADER_END = '\r\n\r\n';

/** Every auto-import offered at the start of an empty line of `file` (relative to the project). */
export async function autoImportOffers(project: string, file: string): Promise<AutoImport[]> {
	const server = Bun.spawn([join(project, 'node_modules/.bin/tsc'), '--lsp', '-stdio'], {
		cwd: project,
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'ignore',
		timeout: 60_000,
	});

	const pending = new Map<number, (message: Message) => void>();

	const send = (message: object) => {
		const body = JSON.stringify({ jsonrpc: '2.0', ...message });

		server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}${HEADER_END}${body}`);
		server.stdin.flush();
	};

	const receive = (message: Message) => {
		if (message.id === undefined) {
			return;
		}

		// The server asks the editor for settings and registrations: none are needed here.
		if (message.method) {
			const settings = message.params?.items?.map(() => null) ?? null;

			send({ id: message.id, result: settings });

			return;
		}

		pending.get(message.id)?.(message);
	};

	const read = async () => {
		let buffer = Buffer.alloc(0);

		for await (const chunk of server.stdout) {
			buffer = Buffer.concat([buffer, chunk]);

			for (;;) {
				const header = buffer.indexOf(HEADER_END);

				const length = Number(
					/Content-Length: (\d+)/.exec(buffer.toString('utf8', 0, header))?.[1],
				);

				const start = header + HEADER_END.length;

				if (header < 0 || buffer.length < start + length) {
					break;
				}

				receive(JSON.parse(buffer.toString('utf8', start, start + length)));
				buffer = buffer.subarray(start + length);
			}
		}

		for (const resolve of pending.values()) {
			resolve({ error: { message: 'The language server stopped.' } });
		}
	};

	const reading = read();

	let id = 0;

	const request = async (method: string, params: object): Promise<Message> => {
		const reply = new Promise<Message>((resolve) => pending.set(++id, resolve));

		send({ id, method, params });

		const message = await reply;

		if (message.error) {
			throw new Error(`${method} failed: ${message.error.message}`);
		}

		return message;
	};

	try {
		const uri = Bun.pathToFileURL(join(project, file)).href;

		const text = await Bun.file(join(project, file)).text();

		await request('initialize', {
			processId: process.pid,
			rootUri: Bun.pathToFileURL(project).href,
			capabilities: {},
		});
		send({ method: 'initialized', params: {} });
		send({
			method: 'textDocument/didOpen',
			params: { textDocument: { uri, languageId: 'typescript', version: 1, text } },
		});

		const reply = await request('textDocument/completion', {
			textDocument: { uri },
			position: { line: text.split('\n').length - 1, character: 0 },
		});

		return (reply.result?.items ?? []).flatMap((item) => item.data?.autoImport ?? []);
	} finally {
		server.kill();
		await reading;
	}
}
