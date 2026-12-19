import { expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	resolveTemplateRoot,
	runCreateStrata,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	applyChanges,
	installCapability,
} from '../../../packages/strata-starter/src/installCapability.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { renderSeedTs } from '../../../packages/strata-starter/src/renderMigrations.ts';
import { git } from '../../helpers/git.ts';

function project(args: string[], starterVersion?: string) {
	const dir = mkdtempSync(join(tmpdir(), 'strata-install-test-'));

	const root = join(dir, 'shop');

	const templateRoot = resolveTemplateRoot();

	generateProject({
		projectName: 'shop',
		targetDir: root,
		templateRoot,
		layers: layersFromFlags(parseCreateStrataArgs(['shop', '--yes', ...args])),
		starterVersion,
	});

	return {
		root,
		read: (file: string) => readFileSync(join(root, file), 'utf8'),
		install: (command: string) => installCapability(root, command, templateRoot, generateProject),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function installWithMigration(
	root: string,
	capability: string,
	install: (command: string) => string[],
) {
	const directory = join(root, 'src/db/migrations');

	const history = () =>
		Object.fromEntries(
			readdirSync(directory)
				.sort()
				.map((file) => [file, readFileSync(join(directory, file), 'utf8')]),
		);

	const before = history();

	const latest = Object.keys(before).at(-1)?.split('_', 1)[0];

	const file = `${String(Number(latest) + 1).padStart(4, '0')}_install_${capability}.ts`;

	const changed = install(`install:${capability}`);

	expect(changed).toContain(`src/db/migrations/${file}`);
	const sql = readFileSync(join(directory, file), 'utf8');

	expect(history()).toEqual({ ...before, [file]: sql });

	return { changed, sql };
}

test('installers compose, preserve registration and leave applied migrations and secrets intact', async () => {
	const { root, read, install, cleanup } = project(['--tenancy=rls', '--registration']);

	try {
		const schema = 'src/db/migrations/0001_starter_schema.ts';

		const indexes = 'src/db/migrations/0008_auth_credential_indexes.ts';

		const baseline = [read(schema), read(indexes)];

		writeFileSync(join(root, 'src/db/migrations/0042_customer.ts'), '// customer');
		writeFileSync(join(root, '.env'), 'LOCAL=original');
		writeFileSync(join(root, 'src/policies/register.ts'), '// custom policy');
		expect(await runCreateStrata(['install:api'], root)).toBe(0);
		const sql = read('src/db/migrations/0043_install_api.ts');

		expect(sql).toContain('CREATE TABLE api_tokens');
		expect(sql).toContain('FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('token_membership');
		expect(sql).toContain('idx_api_tokens_expiry');
		expect(sql).not.toContain('CREATE TABLE users');
		expect(install('install:api')).toEqual([]);
		// The API install added one setting to .env.example; .env gets it and keeps every line.
		const apiEnvironment = 'LOCAL=original\n# Added from .env.example\nAUTH_BASIC_ENABLED=false\n';

		expect(read('.env')).toBe(apiEnvironment);
		expect(await runCreateStrata(['install:api'], root)).toBe(0);
		expect(await runCreateStrata(['install:api', '--force'], root)).toBe(1);
		expect(install('install:oidc')).toContain('src/config/auth.ts');
		expect(install('install:saml')).toContain('src/db/migrations/0044_install_saml.ts');
		expect(install('install:scim')).toContain('src/config/auth.ts');
		expect(read('src/db/migrations/0044_install_saml.ts')).toContain('auth_saml_assertions');
		expect(read('package.json')).toContain('@node-saml/node-saml');
		expect(read('src/config/auth.ts')).toContain('oidc: true');
		expect(read('src/config/auth.ts')).toContain('scim: true');
		expect(read('strata.layers.json')).toContain('"registration": true');
		expect(read('.env').startsWith(apiEnvironment)).toBe(true);
		expect(read('.env')).toMatch(/^OAUTH_STATE_SECRET=[0-9a-f]{64}$/m);
		expect(read('.env')).toMatch(/^SCIM_BEARER_TOKEN=[0-9a-f]{64}$/m);
		expect(read('src/policies/register.ts')).toBe('// custom policy');
		expect([read(schema), read(indexes)]).toEqual(baseline);
		expect(install('install:saml')).toEqual([]);
		expect(install('install:oidc')).toEqual([]);
		expect(install('install:scim')).toEqual([]);
	} finally {
		cleanup();
	}
});

test('API applications support provisioning without installing browser providers', () => {
	const { root, install, read, cleanup } = project(['--frontend=api']);

	try {
		expect(install('install:api')).toEqual([]);
		expect(() => install('install:oidc')).toThrow('requires React');
		expect(() => install('install:saml')).toThrow('requires React');
		expect(() => install('install:unknown')).toThrow('Choose');
		const { sql } = installWithMigration(root, 'scim', install);

		expect(sql).toContain('ALTER TABLE users ADD COLUMN');
		expect(read('src/config/auth.ts')).not.toContain('saml:');
	} finally {
		cleanup();
	}
});

test('edited and linked targets fail before any application file changes', () => {
	const { root, read, install, cleanup } = project([]);

	try {
		const previous = read('.env.example');

		const file = join(root, 'src/config/auth.ts');

		writeFileSync(file, '// custom');

		expect(() => install('install:api')).toThrow('src/config/auth.ts');
		expect(read('src/config/auth.ts')).toBe('// custom');
		rmSync(file);
		symlinkSync(join(root, '.env.example'), file);
		expect(() => install('install:api')).toThrow('Unexpected file type');
		expect(read('.env.example')).toBe(previous);
		expect(read('strata.layers.json')).not.toContain('cookie-token');
	} finally {
		cleanup();
	}
});

test('a change discovered during replacement rolls back earlier writes and new folders', () => {
	const root = mkdtempSync(join(tmpdir(), 'strata-rollback-'));

	try {
		mkdirSync(join(root, '.strata'));
		writeFileSync(join(root, 'file'), 'original');
		const change = { file: 'file', original: 'original', content: 'replacement' };

		expect(() =>
			applyChanges(root, [
				change,
				{ file: 'a/b/new', content: 'new' },
				{ file: 'a/c/new', content: 'new' },
				change,
			]),
		).toThrow('Concurrent change');
		expect(readFileSync(join(root, 'file'), 'utf8')).toBe('original');
		expect(readdirSync(root).sort()).toEqual(['.strata', 'file']);
		expect(readdirSync(join(root, '.strata'))).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.each(['link', 'rename'])(
	'unsupported filesystem %s fails before any original file moves and needs no recovery',
	(operation) => {
		const { root, read, cleanup } = project([]);

		try {
			writeFileSync(join(root, '.env'), 'SESSION_SECRET=untouched\n', { mode: 0o400 });
			chmodSync(join(root, 'src/config'), 0o750);
			const files = ['src/config/auth.ts', '.env', '.strata/generator.json', 'strata.layers.json'];

			const before = files.map((file) => ({
				file,
				original: read(file),
				inode: statSync(join(root, file)).ino,
				mode: statSync(join(root, file)).mode,
			}));

			const moved: string[] = [];

			expect(() =>
				applyChanges(
					root,
					before.map(({ file, original }) => ({ file, original, content: `${original}changed` })),
					{
						move(from, to) {
							if (files.some((file) => join(root, file) === from)) {
								moved.push(from);
							}

							if (operation === 'rename') {
								throw new Error('Injected unsupported rename');
							}

							renameSync(from, to);
						},
						place() {
							throw new Error('Injected unsupported hard link');
						},
					},
				),
			).toThrow(
				'supports exclusive hard links and same-filesystem renames. No application files were changed.',
			);
			expect(moved).toEqual([]);
			for (const { file, original, inode, mode } of before) {
				expect(read(file)).toBe(original);
				expect(statSync(join(root, file)).ino).toBe(inode);
				expect(statSync(join(root, file)).mode).toBe(mode);
			}

			expect(statSync(join(root, 'src/config')).mode & 0o777).toBe(0o750);
			expect(readdirSync(join(root, '.strata'))).toEqual(['generator.json']);
		} finally {
			cleanup();
		}
	},
);

test.each([0o077, 0o022])(
	'failed restoration after successful preflight retains private numbered recovery files under umask %i',
	(mask) => {
		const previousMask = process.umask(mask);

		const { root, read, cleanup } = project([]);

		try {
			git(root, 'init', '-q');
			writeFileSync(join(root, '.env'), 'SESSION_SECRET=original\n', { mode: 0o600 });
			let probed = false;

			expect(() =>
				applyChanges(root, [{ file: '.env', original: read('.env'), content: 'new' }], {
					place(from, to) {
						if (to === join(root, '.env')) {
							throw new Error('Injected commit and rollback failure');
						}

						linkSync(from, to);
						probed = true;
					},
				}),
			).toThrow('Restore saved files');
			expect(probed).toBe(true);
			const staging = join(root, '.strata/install-pending');

			expect(readdirSync(staging).sort()).toEqual(['.gitignore', '0', '0.old', 'files.json']);
			expect(read('.strata/install-pending/0.old')).toBe('SESSION_SECRET=original\n');
			expect(JSON.parse(read('.strata/install-pending/files.json'))).toEqual(['.env']);
			expect(statSync(staging).mode & 0o777).toBe(0o700);
			for (const file of ['.gitignore', '0', '0.old', 'files.json']) {
				expect(statSync(join(staging, file)).mode & 0o777).toBe(0o600);
			}

			expect(
				git(root, 'ls-files', '--others', '--exclude-standard', '--', '.strata/install-pending'),
			).toBe('');
			expect(read('.dockerignore').split('\n')).toContain('.strata');
		} finally {
			cleanup();
			process.umask(previousMask);
		}
	},
);

test.each(['.env', 'strata.layers.json'])(
	'a write failure in %s restores source and environment, with their original modes',
	(file) => {
		const { root, read, cleanup } = project([]);

		try {
			const env = join(root, '.env');

			writeFileSync(env, 'SESSION_SECRET=mine\n', { mode: 0o600 });
			const source = 'src/config/auth.ts';

			const manifest = 'strata.layers.json';

			const originalEnv = read('.env');

			const originalSource = read(source);

			const originalManifest = read(manifest);

			const changes = [
				{ file: source, original: originalSource, content: '// replacement' },
				{ file: '.env', original: originalEnv, content: `${originalEnv}FEATURE_SCIM=false\n` },
				{ file: manifest, original: originalManifest, content: '{}' },
			];

			expect(() =>
				applyChanges(root, changes, {
					place(from, to) {
						if (to === join(root, file) && !from.endsWith('.old')) {
							throw new Error('Simulated write failure');
						}

						linkSync(from, to);
					},
				}),
			).toThrow('Simulated write failure');
			expect([read(source), read('.env'), read(manifest)]).toEqual([
				originalSource,
				originalEnv,
				originalManifest,
			]);
			expect(statSync(env).mode & 0o777).toBe(0o600);
			expect(readdirSync(join(root, '.strata'))).toEqual(['generator.json']);
			applyChanges(root, changes);
			expect(read('.env')).toBe(`${originalEnv}FEATURE_SCIM=false\n`);
			expect(statSync(env).mode & 0o777).toBe(0o600);
		} finally {
			cleanup();
		}
	},
);

test('a concurrent edit during replacement is preserved and an overlapping commit is refused', () => {
	const { root, read, cleanup } = project([]);

	try {
		const file = 'src/config/auth.ts';

		expect(() =>
			applyChanges(root, [{ file, original: read(file), content: '// installer' }], {
				move(from, to) {
					if (from === join(root, file)) {
						expect(() => applyChanges(root, [])).toThrow('Another installation is pending');
						writeFileSync(from, '// concurrent');
					}

					renameSync(from, to);
				},
			}),
		).toThrow(`Concurrent change in ${file}`);
		expect(read(file)).toBe('// concurrent');
		expect(readdirSync(join(root, '.strata'))).toEqual(['generator.json']);
	} finally {
		cleanup();
	}
});

test('a concurrent file creation is preserved and existing parent modes are retained', () => {
	const { root, read, cleanup } = project([]);

	try {
		const parent = join(root, 'src/config');

		chmodSync(parent, 0o750);
		const file = 'src/config/concurrent.ts';

		expect(() =>
			applyChanges(root, [{ file, content: '// installer' }], {
				place(from, to) {
					if (to === join(root, file)) {
						writeFileSync(to, '// concurrent');
					}

					linkSync(from, to);
				},
			}),
		).toThrow('EEXIST');
		expect(read(file)).toBe('// concurrent');
		applyChanges(root, [{ file: 'src/config/new/child.ts', content: '// installed' }]);
		expect(statSync(parent).mode & 0o777).toBe(0o750);
		expect(statSync(join(parent, 'new')).mode & 0o777).toBe(0o755);
		expect(statSync(join(parent, 'new/child.ts')).mode & 0o777).toBe(0o644);
		expect(readdirSync(join(root, '.strata'))).toEqual(['generator.json']);
	} finally {
		cleanup();
	}
});

test('rollback preserves files in a newly created directory when another writer changed them', () => {
	const { root, read, cleanup } = project([]);

	try {
		const file = join(root, 'new/child.ts');

		expect(() =>
			applyChanges(
				root,
				[
					{ file: 'new/child.ts', content: '// installed' },
					{ file: 'second.ts', content: '// planned' },
				],
				{
					place(from, to) {
						if (to === join(root, 'second.ts')) {
							writeFileSync(file, '// concurrent');
							throw new Error('Simulated write failure');
						}

						linkSync(from, to);
					},
				},
			),
		).toThrow('Restore saved files');
		expect(read('new/child.ts')).toBe('// concurrent');
		expect(existsSync(join(root, 'second.ts'))).toBe(false);
	} finally {
		cleanup();
	}
});

test('recovery copies of .env stay private and outside Git after a concurrent edit', () => {
	const { root, read, cleanup } = project([]);

	try {
		git(root, 'init', '-q');
		const env = join(root, '.env');

		writeFileSync(env, 'SESSION_SECRET=original', { mode: 0o600 });
		expect(() =>
			applyChanges(
				root,
				[
					{ file: '.env', original: read('.env'), content: 'SESSION_SECRET=staged' },
					{ file: 'second.ts', content: '// planned' },
				],
				{
					place(from, to) {
						if (to === join(root, 'second.ts')) {
							writeFileSync(env, 'SESSION_SECRET=developer');
							throw new Error('Simulated write failure');
						}

						linkSync(from, to);
					},
				},
			),
		).toThrow('Restore saved files');
		const pending = '.strata/install-pending';

		expect(read('.env')).toBe('SESSION_SECRET=developer');
		expect(statSync(join(root, pending)).mode & 0o777).toBe(0o700);
		expect(read(`${pending}/0.old`)).toBe('SESSION_SECRET=original');
		expect(JSON.parse(read(`${pending}/files.json`))).toEqual(['.env', 'second.ts']);
		expect(git(root, 'ls-files', '--others', '--exclude-standard', '--', pending)).toBe('');
	} finally {
		cleanup();
	}
});

test('installer refuses incomplete projects, unsupported guards and invalid provenance', () => {
	const { root, read, install, cleanup } = project([]);

	try {
		const manifest = 'strata.layers.json';

		const original = read(manifest);

		const file = join(root, manifest);

		writeFileSync(file, '{}');
		expect(() => install('install:api')).toThrow('generated Strata project');
		writeFileSync(file, original.replace('"auth": "cookie"', '"auth": "token"'));
		expect(() => install('install:api')).toThrow('current React or API');
		writeFileSync(file, original.replace('Generation provenance only.', 'Custom notes.'));
		expect(() => install('install:api')).toThrow(`Cannot update ${manifest}`);
		writeFileSync(file, original);
		writeFileSync(join(root, '.strata/generator.json'), '{}');
		expect(() => install('install:api')).toThrow('Unsupported generator inventory');
		rmSync(file);
		expect(() => install('install:api')).toThrow('Missing generated file');
	} finally {
		cleanup();
	}
});

test.each(['headers', 'jwt', 'cookie-token-jwt'])(
	'installers refuse a manifest that names the unknown %s auth stack before writing',
	(removed) => {
		const { root, read, install, cleanup } = project(['--frontend=api']);

		try {
			const manifest = read('strata.layers.json');

			const unknown = manifest.replace('"auth": "token"', `"auth": "${removed}"`);

			expect(unknown).not.toBe(manifest);
			writeFileSync(join(root, 'strata.layers.json'), unknown);
			const inventory = read('.strata/generator.json');

			const environment = read('.env.example');

			expect(() => install('install:scim')).toThrow('Invalid starter auth.');
			expect(read('strata.layers.json')).toBe(unknown);
			expect(read('.strata/generator.json')).toBe(inventory);
			expect(read('.env.example')).toBe(environment);
		} finally {
			cleanup();
		}
	},
);

test('migration preflight refuses ambiguous names and exhausted numbering before writing', () => {
	const { root, read, install, cleanup } = project([]);

	try {
		const before = read('src/config/auth.ts');

		const migrations = join(root, 'src/db/migrations');

		writeFileSync(join(migrations, 'zz_custom.ts'), '// custom');
		expect(() => install('install:saml')).toThrow('numbered starter migrations');
		rmSync(join(migrations, 'zz_custom.ts'));
		writeFileSync(join(migrations, '9999_last.ts'), '// last');
		expect(() => install('install:api')).toThrow('numbering exhausted');
		expect(read('src/config/auth.ts')).toBe(before);
	} finally {
		cleanup();
	}
});

test('install staging refuses invalid paths and retains the original on failed restoration', () => {
	const { root, read, cleanup } = project([]);

	try {
		expect(() => applyChanges(root, [{ file: 'missing/../../other', content: 'new' }])).toThrow(
			'Invalid starter path',
		);
		const file = 'src/config/auth.ts';

		const original = read(file);

		expect(() => applyChanges(root, [{ file, content: 'new' }])).toThrow('Local changes');
		expect(() =>
			applyChanges(root, [{ file, original, content: 'new' }], {
				place(from, to) {
					if (to === join(root, file)) {
						throw new Error('Simulated storage error after preflight');
					}

					linkSync(from, to);
				},
			}),
		).toThrow('Restore saved files');
		const saved = readdirSync(join(root, '.strata')).find((entry) => entry.startsWith('install-'));

		expect(read(`.strata/${saved}/0.old`)).toBe(original);
		expect(JSON.parse(read(`.strata/${saved}/files.json`))).toEqual([file]);
		rmSync(join(root, '.strata'), { recursive: true });
		expect(() => applyChanges(root, [])).toThrow('ENOENT');
	} finally {
		cleanup();
	}
});

test('CLI output stays formatted through capability installs while preserving secrets', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'strata-install-formatted-'));

	const root = join(dir, 'demo');

	const read = (file: string) => readFileSync(join(root, file), 'utf8');

	const check = () => {
		const result = Bun.spawnSync([process.execPath, 'fmt', '--no-script', '--check'], {
			cwd: root,
		});

		expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
	};

	try {
		expect(await runCreateStrata(['demo', '--yes'], dir)).toBe(0);
		check();
		const secrets = read('.env');

		const install = (command: string) =>
			installCapability(root, command, resolveTemplateRoot(), generateProject);

		for (const command of ['install:api', 'install:oidc', 'install:saml', 'install:scim']) {
			expect(install(command)).toContain('strata.layers.json');
			check();
			expect(install(command)).toEqual([]);
		}

		expect(read('.env').startsWith(secrets)).toBe(true);
		expect(read('.env')).toMatch(/^SCIM_BEARER_TOKEN=[0-9a-f]{64}$/m);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('formatter errors discard the incomplete owned tree before secret creation', () => {
	const dir = mkdtempSync(join(tmpdir(), 'strata-format-error-'));

	const targetDir = join(dir, 'shop');

	try {
		const templateRoot = join(dir, 'templates');

		mkdirSync(templateRoot);
		writeFileSync(join(templateRoot, 'invalid.ts'), 'export const = ;');
		const layers = layersFromFlags(parseCreateStrataArgs(['shop', '--yes']));

		expect(() =>
			generateProject({ projectName: 'shop', templateRoot, targetDir, layers }, 'bun'),
		).toThrow('Could not format starter files');
		expect(existsSync(targetDir)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('passkeys install explicitly on React and API with immutable schema history', () => {
	for (const profile of [['--tenancy=rls'], ['--frontend=api']]) {
		const { root, read, install, cleanup } = project(profile);

		try {
			const schema = read('src/db/migrations/0001_starter_schema.ts');

			expect(schema).not.toContain('auth_passkeys');
			expect(read('src/bootstrap/authDirectory.ts')).not.toContain('passkeys');
			expect(read('package.json')).not.toContain('@simplewebauthn/server');
			const { changed, sql } = installWithMigration(root, 'passkeys', install);

			expect(changed).toContain('src/http/controllers/PasskeyController.ts');
			expect(install('install:passkeys')).toEqual([]);
			expect(read('src/db/migrations/0001_starter_schema.ts')).toBe(schema);
			expect(sql).toContain('auth_passkey_challenges');
			expect(read('package.json')).toContain('@simplewebauthn/server');
			// Password resets and unverified claims forget passkeys once the directory selects them.
			expect(read('src/bootstrap/authDirectory.ts')).toContain('  passkeys: true,');
		} finally {
			cleanup();
		}
	}
});

test('passkeys are opt-in and require both administrator capabilities', () => {
	const flags = parseCreateStrataArgs(['shop', '--passkeys', '--yes']);

	const layers = layersFromFlags(flags);

	const plan = compileStarterFeatures(layers);

	expect(plan.layers.passkeys).toBe(true);
	expect(
		plan.requirements.filter((item) => item.feature === 'passkeys').map((item) => item.capability),
	).toEqual(['auth:mfa', 'auth:email-verification']);
	// @ts-expect-error Reject malformed input from JavaScript consumers.
	expect(() => compileStarterFeatures({ ...layers, passkeys: 'yes' })).toThrow(
		'Invalid passkeys setting',
	);
	expect(() =>
		compileStarterFeatures({ ...layers, extras: { ...layers.extras, emailVerification: false } }),
	).toThrow('Passkeys require');
	layers.extras.mfa = false;
	expect(() => compileStarterFeatures(layers)).toThrow('Passkeys require');
});

test('an install adds its new secrets to .env with fresh values and leaves existing lines', async () => {
	const { root, read, cleanup } = project(['--frontend=react']);

	try {
		writeFileSync(join(root, '.env'), 'SESSION_SECRET=mine\n');
		expect(await runCreateStrata(['install:scim'], root)).toBe(0);
		const env = read('.env');

		expect(env.startsWith('SESSION_SECRET=mine\n# Added from .env.example\n')).toBe(true);
		// A placeholder in .env.example becomes a private value in .env.
		expect(read('.env.example')).toMatch(/^SCIM_BEARER_TOKEN=dev-scim-token-change-me$/m);
		expect(env).toMatch(/^SCIM_BEARER_TOKEN=[0-9a-f]{64}$/m);
		// Only settings the install introduced: none of the starter's other keys.
		expect(env).not.toContain('TOKEN_HASH_PEPPER');
	} finally {
		cleanup();
	}
});

test('installers refuse an app generated by another create-strata major', async () => {
	const { root, read, cleanup } = project(['--frontend=react']);

	try {
		const inventory = JSON.parse(read('.strata/generator.json'));

		// The generator records its release; this checkout renders the same major.
		const release = JSON.parse(
			readFileSync(join(import.meta.dir, '../../../packages/strata-starter/package.json'), 'utf8'),
		).version;

		expect(inventory.starter).toBe(release);
		const other = Number(release.split('.')[0]) + 1;

		writeFileSync(
			join(root, '.strata/generator.json'),
			`${JSON.stringify({ ...inventory, starter: `${other}.0.0` }, null, 2)}\n`,
		);
		expect(() =>
			installCapability(root, 'install:scim', resolveTemplateRoot(), generateProject),
		).toThrow(
			`This app was generated by create-strata ${other}.x and this is ${release}. Run bunx create-strata@${other} install:scim.`,
		);

		// Apps from before the version was recorded are matched by their framework range.
		const { starter: _starter, ...unrecorded } = inventory;

		writeFileSync(join(root, '.strata/generator.json'), `${JSON.stringify(unrecorded, null, 2)}\n`);
		const manifest = JSON.parse(read('package.json'));

		manifest.dependencies['@getstrata/core'] = `^${other}.0.0`;
		writeFileSync(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
		expect(() =>
			installCapability(root, 'install:scim', resolveTemplateRoot(), generateProject),
		).toThrow(`Run bunx create-strata@${other} install:scim.`);
		manifest.dependencies['@getstrata/core'] = 'workspace:*';
		writeFileSync(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
		expect(() =>
			installCapability(root, 'install:scim', resolveTemplateRoot(), generateProject),
		).toThrow('Cannot tell which create-strata release generated this app.');
		delete manifest.dependencies['@getstrata/core'];
		writeFileSync(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
		expect(() =>
			installCapability(root, 'install:scim', resolveTemplateRoot(), generateProject),
		).toThrow('Cannot tell which create-strata release generated this app.');
		expect(read('src/config/auth.ts')).not.toContain('scim: true');
	} finally {
		cleanup();
	}
});

test('an install in a project without .env leaves it to env:init', () => {
	const { root, cleanup } = project(['--frontend=react']);

	try {
		installCapability(root, 'install:scim', resolveTemplateRoot(), generateProject);
		expect(existsSync(join(root, '.env'))).toBe(false);
	} finally {
		cleanup();
	}
});

test.each([
	[0o400, 0o400],
	[0o644, 0o600],
])(
	'an updated dotenv file keeps its owner access and becomes private (%i)',
	(initial, expected) => {
		const { root, read, install, cleanup } = project([]);

		try {
			const env = join(root, '.env');

			writeFileSync(env, 'SESSION_SECRET=mine\n');
			chmodSync(env, initial);
			expect(install('install:scim')).toContain('.env');
			expect(read('.env')).toMatch(/^SESSION_SECRET=mine$/m);
			expect(statSync(env).mode & 0o777).toBe(expected);
		} finally {
			cleanup();
		}
	},
);

test('a settings conflict leaves the application unchanged for retry', async () => {
	const { root, read, cleanup } = project(['--frontend=react']);

	try {
		const original = read('strata.layers.json');

		const example = read('.env.example');

		const conflict = 'APP_NAME=first\nAPP_NAME=second\n';

		writeFileSync(join(root, '.env'), conflict);
		expect(await runCreateStrata(['install:scim'], root)).toBe(1);
		expect(read('strata.layers.json')).toBe(original);
		expect(read('.env.example')).toBe(example);
		expect(read('.env')).toBe(conflict);
		writeFileSync(join(root, '.env'), 'APP_NAME=first\n');
		expect(await runCreateStrata(['install:scim'], root)).toBe(0);
		expect(read('.env')).toContain('SCIM_BEARER_TOKEN=');
	} finally {
		cleanup();
	}
});

test('patch releases recognize pristine versioned files and preserve real edits', () => {
	const { root, read, install, cleanup } = project(['--frontend=react']);

	try {
		const release = JSON.parse(read('.strata/generator.json')).starter;

		const recorded = `${release.split('.')[0]}.0.99`;

		for (const file of ['README.md', 'package.json', '.strata/generator.json']) {
			writeFileSync(join(root, file), read(file).replaceAll(release, recorded));
		}

		const inventory = JSON.parse(read('.strata/generator.json'));

		delete inventory.starter;
		writeFileSync(join(root, '.strata/generator.json'), `${JSON.stringify(inventory, null, 2)}\n`);

		const readme = read('README.md');

		writeFileSync(join(root, 'README.md'), `${readme}My change\n`);
		expect(() => install('install:passkeys')).toThrow('README.md');
		writeFileSync(join(root, 'README.md'), readme);
		expect(install('install:passkeys')).toContain('README.md');
		expect(read('README.md')).toContain(recorded);
		expect(read('package.json')).toContain(`^${recorded}`);
		expect(JSON.parse(read('.strata/generator.json')).starter).toBe(recorded);
		expect(install('install:passkeys')).toEqual([]);
	} finally {
		cleanup();
	}
});

for (const frontend of ['react', 'api']) {
	for (const tenancy of ['none', 'rls']) {
		for (const recorded of [true, false]) {
			for (const updateDeclarations of [true, false]) {
				test(`historical ${frontend}/${tenancy} installs preserve dependency upgrades (recorded=${recorded}, declarations=${updateDeclarations})`, () => {
					const { root, read, install, cleanup } = project(
						[`--frontend=${frontend}`, `--tenancy=${tenancy}`],
						'9.0.0',
					);

					try {
						const metadata = JSON.parse(read('.strata/generator.json'));

						if (!recorded) {
							delete metadata.starter;
							writeFileSync(
								join(root, '.strata/generator.json'),
								`${JSON.stringify(metadata, null, 2)}\n`,
							);
						}

						if (tenancy === 'rls') {
							const previous = read('README.md')
								.replaceAll(
									'import { createBunSqlPool } from "@getstrata/core/database/bunSql";\n',
									'',
								)
								.replaceAll(
									'const db = createBunSqlPool({ url });',
									'const db = new Bun.SQL(url);',
								);

							expect(previous).toContain('new Bun.SQL(url)');
							writeFileSync(join(root, 'README.md'), previous);
						}

						const pkg = JSON.parse(read('package.json'));

						if (updateDeclarations) {
							pkg.dependencies['@getstrata/core'] = '^9.0.1';
							pkg.dependencies['@getstrata/cli'] = '~9.0.1';
							pkg.dependencies['@getstrata/bootstrap'] = '9.0.1';
						}

						pkg.dependencies['application-dependency'] = '^1.2.3';
						pkg.scripts.check = 'tsc --noEmit && echo app-check';
						pkg.description = 'Application-owned metadata';
						writeFileSync(join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
						// Lockfiles are application-owned. Packed public-package tests resolve real packages.
						writeFileSync(join(root, 'bun.lock'), 'application lockfile resolving 9.0.1\n');
						writeFileSync(join(root, '.env'), 'SESSION_SECRET=mine\nDATABASE_URL=local\n');
						writeFileSync(join(root, 'src/policies/register.ts'), '// application policy\n');
						writeFileSync(
							join(root, 'src/db/migrations/0042_customer.ts'),
							'// customer data migration\n',
						);
						const history = read('src/db/migrations/0001_starter_schema.ts');

						const urls = read('.env.example').match(/^TEST_\w*DATABASE_URL=.*$/gm);

						expect(install('install:passkeys')).toContain('package.json');
						expect(install('install:passkeys')).toEqual([]);
						const command = frontend === 'react' ? 'install:saml' : 'install:scim';

						expect(install(command)).toContain('strata.layers.json');
						expect(install(command)).toEqual([]);

						if (tenancy === 'rls') {
							expect(read('README.md')).toContain('createBunSqlPool({ url })');
						}

						const after = JSON.parse(read('package.json'));

						const added = {
							'@simplewebauthn/server': '^14.2.1',
							...(frontend === 'react' ? { '@node-saml/node-saml': '^5.2.0' } : {}),
						};

						expect(after).toEqual({ ...pkg, dependencies: { ...pkg.dependencies, ...added } });
						expect(read('bun.lock')).toBe('application lockfile resolving 9.0.1\n');
						expect(read('.env').startsWith('SESSION_SECRET=mine\nDATABASE_URL=local\n')).toBe(true);
						expect(read('src/policies/register.ts')).toBe('// application policy\n');
						expect(read('src/db/migrations/0042_customer.ts')).toBe('// customer data migration\n');
						expect(read('src/db/migrations/0001_starter_schema.ts')).toBe(history);
						expect(read('.env.example').match(/^TEST_\w*DATABASE_URL=.*$/gm)).toEqual(urls);
						expect(JSON.parse(read('.strata/generator.json')).starter).toBe('9.0.0');
					} finally {
						cleanup();
					}
				});
			}
		}
	}
}

test('a dependency conflict is actionable, preserves all files and can be retried after resolution', () => {
	const { root, read, install, cleanup } = project([], '9.0.0');

	try {
		const pkg = JSON.parse(read('package.json'));

		pkg.dependencies['@getstrata/core'] = '^9.0.1';
		pkg.dependencies['@simplewebauthn/server'] = '^15.0.0';
		writeFileSync(join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
		const files = [
			'package.json',
			'.strata/generator.json',
			'strata.layers.json',
			'.env.example',
			'src/config/auth.ts',
		];

		const before = files.map(read);

		expect(() => install('install:passkeys')).toThrow('@simplewebauthn/server must be ^14.2.1');
		expect(files.map(read)).toEqual(before);
		expect(existsSync(join(root, '.strata/install-pending'))).toBe(false);
		delete pkg.dependencies['@simplewebauthn/server'];
		writeFileSync(join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
		expect(install('install:passkeys')).toContain('package.json');
	} finally {
		cleanup();
	}
});

test.each(['^10.0.0', 'workspace:*', '>=9.0.0'])(
	'recorded provenance rejects incompatible or ambiguous framework declarations %s without writing',
	(range) => {
		const { root, read, install, cleanup } = project([], '9.0.0');

		try {
			const pkg = JSON.parse(read('package.json'));

			pkg.dependencies['@getstrata/core'] = range;
			writeFileSync(join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
			const before = read('strata.layers.json');

			expect(() => install('install:passkeys')).toThrow(
				'Use a stable 9.x version, caret or tilde range',
			);
			expect(read('strata.layers.json')).toBe(before);
			expect(existsSync(join(root, '.strata/install-pending'))).toBe(false);
		} finally {
			cleanup();
		}
	},
);

test.each(['missing', 'malformed'])(
	'%s historical inventory fails without inferring ownership from package metadata',
	(state) => {
		const { root, read, install, cleanup } = project([], '9.0.0');

		try {
			const file = join(root, '.strata/generator.json');

			if (state === 'missing') {
				rmSync(file);
			} else {
				writeFileSync(file, '{invalid');
			}

			const before = read('package.json');

			expect(() => install('install:passkeys')).toThrow();
			expect(read('package.json')).toBe(before);
			expect(existsSync(join(root, '.strata/install-pending'))).toBe(false);
		} finally {
			cleanup();
		}
	},
);

test('installing on a 9.0.0 template preserves its test URLs and seed provisioning behavior', () => {
	const { root, read, install, cleanup } = project(['--frontend=react'], '9.0.0');

	try {
		const pattern = /_strata_shop_[a-f0-9]{12}_test/g;

		const previous = read('.env.example').replaceAll(pattern, 'shop_test');

		const seed = 'src/db/seed.ts';

		const provision = 'await ensureAppDatabase({ provision: true, environment })';

		const previousSeed = read(seed);

		writeFileSync(join(root, '.env.example'), previous);
		const changed = install('install:scim');

		expect(changed).toContain('.env.example');
		expect(changed).toContain(seed);
		expect(read('.env.example')).toContain('/shop_test');
		expect(read(seed)).not.toBe(previousSeed);
		expect(read(seed).includes(provision)).toBe(previousSeed.includes(provision));
		expect(install('install:passkeys')).toContain('strata.layers.json');
	} finally {
		cleanup();
	}
});

test('only the 9.0.0 baseline includes the standalone provisioning step in a seed', () => {
	const plan = compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(['shop', '--yes'])));

	const legacy = renderSeedTs(plan, true);

	expect(legacy).toContain('import { ensureAppDatabase } from "../bootstrap/ensureDatabase.ts"');
	expect(legacy).toContain('await ensureAppDatabase({ provision: true, environment })');
	expect(
		legacy
			.replace('import { ensureAppDatabase } from "../bootstrap/ensureDatabase.ts";\n', '')
			.replace('\n  await ensureAppDatabase({ provision: true, environment });\n\n', ''),
	).toBe(renderSeedTs(plan));
	expect(renderSeedTs(plan)).not.toContain('ensureAppDatabase');
});

test('malformed dependency entries prevent capability additions before mutation', () => {
	const { root, read, install, cleanup } = project([]);

	try {
		const pkg = JSON.parse(read('package.json'));

		pkg.dependencies.unrelated = 42;
		const original = JSON.stringify(pkg);

		writeFileSync(join(root, 'package.json'), original);
		const inventory = read('.strata/generator.json');

		expect(() => install('install:passkeys')).toThrow('Resolve conflicting dependency changes');
		expect(read('package.json')).toBe(original);
		expect(read('.strata/generator.json')).toBe(inventory);
	} finally {
		cleanup();
	}
});

test('staging refuses a symlink instead of following it to the private inventory', () => {
	const { root, cleanup } = project([]);

	try {
		const target = join(root, '.strata');

		renameSync(target, join(root, 'backup'));
		symlinkSync('backup', target);
		expect(() => applyChanges(root, [])).toThrow('Unexpected file type');
		expect(existsSync(join(root, 'backup/install-pending'))).toBe(false);
	} finally {
		cleanup();
	}
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
	'a read-only inventory directory reports the real staging failure',
	() => {
		const { root, cleanup } = project([]);

		const target = join(root, '.strata');

		try {
			chmodSync(target, 0o500);
			expect(() => applyChanges(root, [])).toThrow('EACCES');
		} finally {
			chmodSync(target, 0o700);
			cleanup();
		}
	},
);

test.each(['cross-device', 'non-exclusive', 'denied'])(
	'filesystem preflight rejects %s placement before moving originals',
	(mode) => {
		const { root, read, cleanup } = project([]);

		try {
			writeFileSync(join(root, '.env'), 'private', { mode: 0o600 });
			const original = read('.env');

			const inode = statSync(join(root, '.env')).ino;

			expect(() =>
				applyChanges(
					root,
					[
						{ file: '.env', original, content: 'changed' },
						{ file: 'src/new/child.ts', content: 'new' },
					],
					{
						deviceOf(path) {
							return mode === 'cross-device' && path === join(root, 'src') ? 2 : 1;
						},
						place(from, to) {
							if (!existsSync(to)) {
								linkSync(from, to);
							} else if (mode === 'denied') {
								throw new Error('inaccessible');
							}
						},
					},
				),
			).toThrow('Filesystem preflight failed');
			expect(statSync(join(root, '.env')).ino).toBe(inode);
			expect(read('.env')).toBe(original);
			expect(existsSync(join(root, '.strata/install-pending'))).toBe(false);
		} finally {
			cleanup();
		}
	},
);
