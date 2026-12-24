import { expect, test } from 'bun:test';
import { join } from 'node:path';

const repositoryRoot = join(import.meta.dir, '../..');

// A child process: Bun reads the credential variables only once, when it starts.
const upload = `
import { createStorageDriver, resolveStorageConfig } from './src/core/storage/storage';

const tokens = [];
const server = Bun.serve({
	hostname: '127.0.0.1',
	port: 0,
	fetch(request) {
		tokens.push(request.headers.get('x-amz-security-token'));
		return new Response('stored');
	},
});
delete process.env.AWS_SESSION_TOKEN;
delete process.env.S3_SESSION_TOKEN;
const storage = createStorageDriver(
	resolveStorageConfig({
		STORAGE_DRIVER: 's3',
		AWS_ACCESS_KEY_ID: 'key',
		AWS_SECRET_ACCESS_KEY: 'secret',
		AWS_BUCKET: 'bucket',
		AWS_ENDPOINT: 'http://127.0.0.1:' + server.port,
	}),
);
await storage.put('fixture.txt', 'data');
await server.stop(true);
console.log(JSON.stringify(tokens));
`;

async function tokensSentBy(environment: Record<string, string>): Promise<unknown> {
	const child = Bun.spawn([process.execPath, '-e', upload], {
		cwd: repositoryRoot,
		env: { PATH: process.env.PATH ?? '', ...environment },
		stdout: 'pipe',
		stderr: 'inherit',
	});

	const output = await new Response(child.stdout).text();

	expect(await child.exited).toBe(0);

	return JSON.parse(output);
}

test('a process started without a session token sends none', async () => {
	// Empty values also keep a developer's .env file out of the child.
	expect(await tokensSentBy({ AWS_SESSION_TOKEN: '', S3_SESSION_TOKEN: '' })).toEqual([null]);
});

test.each(['AWS_SESSION_TOKEN', 'S3_SESSION_TOKEN'])(
	"Bun's S3 client sends %s from the process start, whatever the supplied environment says",
	async (name) => {
		expect(await tokensSentBy({ [name]: 'ambient-token' })).toEqual(['ambient-token']);
	},
);
