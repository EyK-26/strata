/** Exercise each published CLI layout outside the repository, including its assets. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectSpawnOutput } from './bun-test-output';

const selected = process.argv[2];

assert.ok(
	selected === 'starter' || selected === 'create-strata',
	'Choose starter or create-strata',
);
const packageDirectory = join(
	import.meta.dir,
	'../packages',
	selected === 'starter' ? 'strata-starter' : selected,
);

const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'));

const root = await mkdtemp(join(tmpdir(), 'strata-packaged-generator-'));

async function run(command: string[], cwd = root): Promise<string> {
	const child = Bun.spawn(command, {
		cwd,
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60000,
	});

	const result = await collectSpawnOutput(child);

	assert.equal(result.exitCode, 0, `${command.join(' ')} failed:\n${result.output}`);

	return result.output;
}

try {
	const packed = await run(
		['npm', 'pack', '--silent', '--pack-destination', root],
		packageDirectory,
	);

	const archive = packed.trim().split('\n').at(-1);

	assert.ok(typeof archive === 'string' && archive.endsWith('.tgz'));
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({
			private: true,
			dependencies: { [manifest.name]: `file:${join(root, archive)}` },
		}),
	);
	await run([process.execPath, 'install', '--ignore-scripts']);
	for (const file of ['CHANGELOG.md', 'LICENSE', 'README.md']) {
		assert.ok(
			existsSync(join(root, 'node_modules', manifest.name, file)),
			`${manifest.name} must ship ${file}`,
		);
	}

	const cli = join(root, 'node_modules/.bin/create-strata');

	const help = await run([process.execPath, cli, '--help']);

	assert.match(help, /create-strata/);
	assert.match(help, /--api-tokens/);
	assert.doesNotMatch(help, /--auth/);
	await assert.rejects(
		run([process.execPath, cli, 'old', '--auth=headers', '--yes']),
		/Unknown option --auth=headers\./,
	);
	assert.ok(!existsSync(join(root, 'old')));
	for (const [name, frontend, auth] of [
		['api', 'api', 'token'],
		['react', 'react', 'cookie'],
		['combined', 'react', 'cookie-token'],
	] as const) {
		await run([
			process.execPath,
			cli,
			name,
			`--frontend=${frontend}`,
			...(auth === 'cookie-token' ? ['--api-tokens'] : []),
			'--yes',
			'--no-docker',
		]);
		const app = join(root, name);

		assert.ok(existsSync(join(app, 'tsconfig.json')), 'Base templates must be copied');
		assert.ok(existsSync(join(app, 'src/bootstrap/createApp.ts')), 'Application must be generated');
		const generated = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		assert.equal(generated.dependencies['@getstrata/core'], `^${manifest.version}`);
		const agents = await readFile(join(app, 'AGENTS.md'), 'utf8');

		assert.ok(agents.includes(`frontend=${frontend}; database=postgres; auth=${auth};`));
		const layers = JSON.parse(await readFile(join(app, 'strata.layers.json'), 'utf8'));

		assert.equal(layers.layers.auth, auth);
		const env = await readFile(join(app, '.env'), 'utf8');

		assert.doesNotMatch(env, /^AUTH_DEV_HEADERS=true|^JWT_SECRET=/m);
		assert.equal(/^SESSION_SECRET=.+/m.test(env), frontend === 'react');
		assert.match(env, /^TOKEN_HASH_PEPPER=.+/m);
		assert.ok(agents.includes('src/models/register.ts'));
		assert.ok(agents.includes('Product.where({ name:'));
		assert.ok(agents.includes('DB.transaction(() => Product.create(values))'));
		assert.ok(!agents.includes('validate:host'));
		assert.ok(!agents.includes('bun run frontend:build'));

		assert.equal(existsSync(join(app, 'resources/js/Pages/Auth/Login.tsx')), frontend === 'react');
		assert.equal(Boolean(generated.dependencies.react), frontend === 'react');
	}

	console.log(`PASS ${manifest.name}@${manifest.version}: packed CLI generates API and react apps`);
} finally {
	await rm(root, { recursive: true, force: true });
}
