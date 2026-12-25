import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { bootApplication, defineApplication } from '../../src/bootstrap/application';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { writeSourceTsconfig } from '../helpers/sourceTsconfig';

const repository = resolve(import.meta.dir, '../..');

const PEPPER = 'pepper-that-must-not-be-printed-0123456789';

// No server listens here, so a boot that gets past loading fails in another way.
const environment = {
	APP_ENV: 'local',
	APP_DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/loading',
	TOKEN_HASH_PEPPER: PEPPER,
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
};

const roots: string[] = [];

async function application(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'strata-boot-loading-'));

	roots.push(root);
	const entry = `import { defineApplication } from ${JSON.stringify(join(repository, 'src/bootstrap/application/definition.ts'))};
export default defineApplication({ name: 'loading', frontend: 'react' });
`;

	for (const [name, content] of Object.entries({
		'src/app.ts': entry,
		'resources/js/render.tsx': 'export function renderPage() { return ""; }',
		...files,
	})) {
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), content);
	}

	await writeSourceTsconfig(join(root, 'tsconfig.json'));

	return root;
}

const app = defineApplication({ name: 'loading' });

const throwing = 'throw new Error("cannot sign with " + process.env.TOKEN_HASH_PEPPER);';

let previous: string | undefined;

beforeAll(() => {
	previous = process.env.TOKEN_HASH_PEPPER;
	process.env.TOKEN_HASH_PEPPER = PEPPER;
});

afterAll(async () => {
	if (previous === undefined) {
		delete process.env.TOKEN_HASH_PEPPER;
	} else {
		process.env.TOKEN_HASH_PEPPER = previous;
	}

	await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

test.each([
	'src/models/Broken.ts',
	'src/policies/Broken.ts',
	'src/providers/broken.ts',
	'src/modules/broken/index.ts',
	'src/listeners/broken.ts',
	'src/jobs/broken.ts',
	'src/schedule.ts',
])('a throw in %s refuses the boot before anything is opened, and keeps secrets', async (file) => {
	const root = await application({ [file]: throwing });

	const failure = await bootApplication(app, {
		root,
		environment,
		mode: 'http',
		migrate: true,
	}).catch((error: unknown) => error);

	expect(failure).toMatchObject({ code: 'STRATA_BOOT_REFUSAL' });
	expect((failure as Error).message).toBe(`Cannot load ${file}: cannot sign with [redacted]`);
	expect(Bun.inspect(failure)).not.toContain(PEPPER);
});

test('a root without src/app.ts is refused unless everything is registered', async () => {
	const empty = await application({});

	await rm(join(empty, 'src/app.ts'));

	for (const root of [empty, join(empty, 'nowhere')]) {
		await expect(bootApplication(app, { root, environment })).rejects.toThrow(
			`No src/app.ts in ${root}, so nothing can be discovered there.`,
		);
	}

	const partly = defineApplication({ name: 'loading', register: { jobs: [], models: [] } });

	await expect(bootApplication(partly, { root: empty, environment })).rejects.toThrow(
		'or list policies, listeners, providers, modules, schedule under "register"',
	);
});

describe('a command prints a load failure without the secrets it quotes', () => {
	test.each([['doctor'], ['start'], ['policy:list'], ['route:list'], ['queue:work']])(
		'%s',
		async (command) => {
			const root = await application({ 'src/jobs/broken.ts': throwing });

			const run = Bun.spawnSync(
				[process.execPath, join(repository, 'packages/strata-cli/cli.ts'), command],
				{
					cwd: root,
					env: {
						PATH: process.env.PATH,
						...environment,
						QUEUE_DRIVER: 'redis',
						REDIS_URL: 'redis://127.0.0.1:1',
					},
				},
			);

			const output = `${run.stdout}${run.stderr}`;

			expect(run.exitCode).toBe(1);
			expect(output).toContain('src/jobs/broken.ts');
			expect(output).not.toContain(PEPPER);
		},
		30_000,
	);
});

test.each(['start', 'doctor', 'route:list'])(
	'%s names the line of a syntax error in src/app.ts',
	async (command) => {
		const root = await application({ 'src/app.ts': 'export default {\n  name: (\n};\n' });

		const run = Bun.spawnSync(
			[process.execPath, join(repository, 'packages/strata-cli/cli.ts'), command],
			{ cwd: root, env: { PATH: process.env.PATH, ...environment } },
		);

		expect(run.exitCode).toBe(1);
		expect(`${run.stdout}${run.stderr}`).toMatch(/Cannot load src\/app\.ts:3:\d+: /);
	},
	30_000,
);
