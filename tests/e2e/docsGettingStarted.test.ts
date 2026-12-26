/**
 * The getting-started guide, followed as written: its commands run in order, its code blocks are
 * saved where their first line says, and what it says you see is checked.
 */
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { SQL } from 'bun';

import { candidatePackage, useStrataPackage } from '../../scripts/candidate-packages';
import { bootOnFreePort } from '../helpers/freePort';
import { createIsolatedPostgresDatabases } from '../helpers/isolatedPostgres';

const ROOT = resolve(import.meta.dir, '../..');

const PASSWORD = 'StrataDemo!ChangeMe';

interface Step {
	readonly language: string;
	readonly source: string;
}

async function steps(): Promise<Step[]> {
	const guide = await Bun.file(join(ROOT, 'docs/getting-started.md')).text();

	return [...guide.matchAll(/^```(sh|ts)\n([\s\S]*?)^```$/gm)].map(
		([, language = '', source = '']) => ({ language, source }),
	);
}

test('the getting-started guide works as written', async () => {
	const parent = await mkdtemp(join(tmpdir(), 'strata-getting-started-'));

	const databases = await createIsolatedPostgresDatabases(['docs_dev', 'docs_tests']);

	// Only what a shell of a new user has: nothing of this checkout's test environment.
	const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

	let directory = parent;

	let server: Bun.Subprocess | undefined;

	let origin = '';

	const run = async (command: string[]) => {
		const child = Bun.spawn(command, {
			cwd: directory,
			env,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 180_000,
		});

		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		expect({ command: command.join(' '), code, output: code ? stdout + stderr : '' }).toEqual({
			command: command.join(' '),
			code: 0,
			output: '',
		});
	};

	const ready = async () => {
		for (let attempt = 0; attempt < 300; attempt += 1) {
			if ((await fetch(`${origin}/ready`).catch(() => null))?.ok) {
				return;
			}

			await Bun.sleep(200);
		}

		throw new Error('The development server did not become ready.');
	};

	const configure = async (port: number) => {
		const [development, tests] = databases;

		const path = join(directory, '.env');

		let dotenv = await readFile(path, 'utf8');

		// The logins the application generated, on the test's databases.
		const moved = (key: string, database: string) => {
			const url = new URL(new RegExp(`^${key}=(.*)$`, 'm').exec(dotenv)?.[1] ?? '');

			const server = new URL(database);

			url.host = server.host;
			url.pathname = server.pathname;

			if (url.username === server.username) {
				url.password = server.password;
			}

			return url.href;
		};

		const values: Record<string, string> = {
			PORT: String(port),
			APP_URL: `http://127.0.0.1:${port}`,
			DATABASE_URL: moved('DATABASE_URL', development.url),
			MIGRATION_DATABASE_URL: moved('MIGRATION_DATABASE_URL', development.url),
			TEST_DATABASE_URL: moved('TEST_DATABASE_URL', tests.url),
			TEST_MIGRATION_DATABASE_URL: moved('TEST_MIGRATION_DATABASE_URL', tests.url),
		};

		for (const [key, value] of Object.entries(values)) {
			const line = new RegExp(`^${key}=.*$`, 'm');

			dotenv = line.test(dotenv)
				? dotenv.replace(line, () => `${key}=${value}`)
				: `${dotenv}\n${key}=${value}\n`;
		}

		await writeFile(path, dotenv);
	};

	const command = async (line: string) => {
		const words = [...line.matchAll(/"([^"]*)"|[^\s"]+(?:"[^"]*")?/g)].map(([word]) =>
			word.replaceAll('"', ''),
		);

		if (words[0] === 'bunx') {
			await run([process.execPath, join(ROOT, 'packages/create-strata/cli.ts'), ...words.slice(2)]);
		} else if (words[0] === 'cd') {
			directory = join(directory, words[1] ?? '');

			// The candidate package stands in for the published one.
			const manifest = await Bun.file(join(directory, 'package.json')).json();

			useStrataPackage(manifest, await candidatePackage('package', parent), 'package');
			await writeFile(join(directory, 'package.json'), JSON.stringify(manifest, null, 2));
		} else if (words[0] === 'docker') {
			// The test's PostgreSQL server stands in for the Compose service, which creates the
			// application's login when it first starts.
			const [development] = databases;

			const script = await readFile(join(directory, 'db/ensure-postgres-app-role.sql'), 'utf8');

			const sql = new SQL({ url: development.url, database: development.name, max: 1 });

			try {
				await sql.unsafe(script.replaceAll('"my_app"', `"${development.name}"`)).simple();
			} finally {
				await sql.close();
			}
		} else if (line === 'bun run dev') {
			const started = await bootOnFreePort(async (port) => {
				await configure(port);
				server = Bun.spawn([process.execPath, 'run', 'dev'], {
					cwd: directory,
					env,
					stdout: 'ignore',
					stderr: 'inherit',
				});
			});

			origin = started.origin;
			await ready();
		} else {
			if (line === 'bun run db:migrate' && !server) {
				// The port is chosen again when the server starts.
				await configure(3000);
			}

			await run([process.execPath, ...words.slice(1)]);

			// The second migration adds the resource, with the server still running.
			if (line === 'bun run db:migrate' && server) {
				// The development server restarts with the new files, as the guide says.
				await Bun.sleep(1_000);
				await ready();
				await useProducts();
				used = true;
			}
		}
	};

	const cookies = new Map<string, string>();

	let used = false;

	const request = async (path: string, form?: Record<string, string>) => {
		const response = await fetch(origin + path, {
			redirect: 'manual',
			method: form ? 'POST' : 'GET',
			headers: {
				cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
				...(form ? { origin } : {}),
			},
			...(form ? { body: new URLSearchParams(form) } : {}),
		});

		for (const cookie of response.headers.getSetCookie()) {
			const [pair = ''] = cookie.split(';');

			const at = pair.indexOf('=');

			cookies.set(pair.slice(0, at), pair.slice(at + 1));
		}

		return { status: response.status, text: await response.text() };
	};

	/** Send the form of a page, with its token. */
	const submit = async (page: string, action: string, fields: Record<string, string>) => {
		const token = /name="_token" value="([^"]*)"/.exec((await request(page)).text)?.[1] ?? '';

		return request(action, { _token: token, ...fields });
	};

	const useProducts = async () => {
		expect((await request('/')).status).toBe(200);
		expect(
			(await submit('/login', '/login', { email: 'demo@example.com', password: PASSWORD })).status,
		).toBe(302);
		expect((await request('/products')).status).toBe(200);
		expect(
			(await submit('/products/create', '/products', { name: 'Lamp', price: '19.90' })).status,
		).toBe(303);
		expect((await request('/products')).text).toContain('Lamp');
		expect(
			(
				await submit('/products/1/edit', '/products/1?_method=PATCH', {
					name: 'Desk lamp',
					price: '24.00',
				})
			).status,
		).toBe(303);
		expect((await request('/api/v1/products')).text).toContain('Desk lamp');
		expect((await submit('/products', '/products/1?_method=DELETE', {})).status).toBe(303);
		expect((await request('/api/v1/products')).text).not.toContain('Desk lamp');
	};

	try {
		for (const { language, source } of await steps()) {
			if (language === 'sh') {
				for (const line of source.trim().split('\n')) {
					await command(line);
				}

				continue;
			}

			const path = join(directory, /^\/\/ (\S+)\n/.exec(source)?.[1] ?? '');

			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, source);
		}

		expect(used).toBe(true);
	} finally {
		server?.kill('SIGTERM');
		await server?.exited;
		await Promise.all(databases.map((database) => database.drop()));
		await rm(parent, { recursive: true, force: true });
	}
}, 420_000);
