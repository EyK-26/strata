import { expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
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

function project(args: string[]) {
	const dir = mkdtempSync(join(tmpdir(), 'strata-install-test-'));

	const root = join(dir, 'shop');

	const templateRoot = resolveTemplateRoot();

	generateProject({
		projectName: 'shop',
		targetDir: root,
		templateRoot,
		layers: layersFromFlags(parseCreateStrataArgs(['shop', '--yes', ...args])),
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
		// The API install added one setting to .env.example; .env gets it and keeps every line.
		expect(read('.env')).toBe(
			'LOCAL=original\n# Added from .env.example\nAUTH_BASIC_ENABLED=false\n',
		);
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

		expect(() => applyChanges(root, [change, { file: 'a/b/new', content: 'new' }, change])).toThrow(
			'Concurrent change',
		);
		expect(readFileSync(join(root, 'file'), 'utf8')).toBe('original');
		expect(readdirSync(root).sort()).toEqual(['.strata', 'file']);
		expect(readdirSync(join(root, '.strata'))).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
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
		expect(() => applyChanges(root, [{ file: '../other', content: 'new' }])).toThrow(
			'Invalid starter path',
		);
		const file = 'src/config/auth.ts';

		const original = read(file);

		expect(() => applyChanges(root, [{ file, content: 'new' }])).toThrow('Local changes');
		let moves = 0;

		expect(() =>
			applyChanges(root, [{ file, original, content: 'new' }], (from, to) => {
				moves += 1;

				if (moves > 1) {
					throw new Error('Simulated storage error');
				}

				renameSync(from, to);
			}),
		).toThrow('Restore saved files');
		const saved = readdirSync(join(root, '.strata')).find((entry) => entry.startsWith('install-'));

		expect(read(`.strata/${saved}/0.old`)).toBe(original);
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

		expect(read('.env')).toBe(secrets);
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
		expect(read('src/config/auth.ts')).not.toContain('scim: true');
	} finally {
		cleanup();
	}
});

test('an install in a project without .env leaves it to env:init', () => {
	const { root, cleanup } = project(['--frontend=react']);

	try {
		installCapability(root, 'install:scim', resolveTemplateRoot(), generateProject, true);
		expect(existsSync(join(root, '.env'))).toBe(false);
	} finally {
		cleanup();
	}
});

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

		const readme = read('README.md');

		writeFileSync(join(root, 'README.md'), readme + 'My change\n');
		expect(() => install('install:passkeys')).toThrow('README.md');
		writeFileSync(join(root, 'README.md'), readme);
		expect(install('install:passkeys')).toContain('README.md');
		expect(read('README.md')).toContain(recorded);
		expect(read('package.json')).toContain(`^${recorded}`);
		expect(install('install:passkeys')).toEqual([]);
	} finally {
		cleanup();
	}
});

test('installing on an original 9.0 template preserves its test URLs', () => {
	const { root, read, install, cleanup } = project(['--frontend=react']);

	try {
		const pattern = /_strata_shop_[a-f0-9]{12}_test/g;

		const previous = read('.env.example').replaceAll(pattern, 'shop_test');

		writeFileSync(join(root, '.env.example'), previous);
		expect(install('install:scim')).toContain('.env.example');
		expect(read('.env.example')).toContain('/shop_test');
	} finally {
		cleanup();
	}
});
