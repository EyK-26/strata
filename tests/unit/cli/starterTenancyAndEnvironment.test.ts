import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertProductionSecrets } from '@getstrata/bootstrap/secretsGuard';
import {
	createFieldEncryptionCodec,
	resolveFieldEncryptionKeyring,
} from '@getstrata/core/crypto/fieldEncryption';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { csrfTokenOptionsFromEnvironment } from '@getstrata/core/http/csrfToken';

import { createProjectEnvironment } from '../../../packages/strata-starter/src/createEnvironment.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	resolveTemplateRoot,
	runCreateStrata,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { defaultLayers, exampleAppLayers } from '../../../packages/strata-starter/src/presets.ts';
import { renderEnvExample } from '../../../packages/strata-starter/src/renderEnvironment.ts';
import {
	AUTH_STACKS,
	FRONTENDS,
	TENANCY_DRIVERS,
} from '../../../packages/strata-starter/src/types.ts';

const directories: string[] = [];

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), 'starter-private-env-'));

	directories.push(directory);

	return directory;
}

function readEnvironment(directory: string): Record<string, string> {
	return Object.fromEntries(
		readFileSync(join(directory, '.env'), 'utf8')
			.split('\n')
			.filter((line) => /^[A-Z_]+=/.test(line))
			.map((line) => {
				const separator = line.indexOf('=');

				const value = line.slice(separator + 1);

				// Docker --env-file semantics: the value is everything after the first =, verbatim.
				return [line.slice(0, separator), value];
			}),
	);
}

function sourceFiles(directory: string, prefix = ''): Record<string, string> {
	return Object.fromEntries(
		readdirSync(directory, { withFileTypes: true }).flatMap((entry): [string, string][] => {
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;

			if (entry.isDirectory()) {
				return Object.entries(sourceFiles(join(directory, entry.name), path));
			}

			return path === '.env' ? [] : [[path, readFileSync(join(directory, entry.name), 'utf8')]];
		}),
	);
}

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe('starter tenancy and private environment contract', () => {
	test('accepts only none and RLS while retaining tenant-aware ownership', () => {
		expect(TENANCY_DRIVERS).toEqual(['none', 'rls']);
		expect(() => parseCreateStrataArgs(['app', '--yes', '--tenancy=column'])).toThrow();
		expect(() =>
			compileStarterFeatures({ ...defaultLayers(), tenancy: 'column' } as never),
		).toThrow();

		const rls = compileStarterFeatures({ ...defaultLayers(), tenancy: 'rls' });

		expect(rls.decisions.tenantTable).toBe(true);
		expect(rls.decisions.tenantUsers).toBe(true);
		expect(rls.decisions.schemaTenants).toBe(true);
		expect(compileStarterFeatures(defaultLayers()).decisions.tenantTable).toBe(false);

		const directory = join(temporaryDirectory(), 'app');

		generateProject({
			projectName: 'app',
			targetDir: directory,
			layers: rls.layers,
			templateRoot: resolveTemplateRoot(),
		});
		expect(readFileSync(join(directory, 'src/models/User.ts'), 'utf8')).toContain('tenant_id');
		expect(readFileSync(join(directory, 'AGENTS.md'), 'utf8')).toContain(
			'A home tenant or platform role grants no workspace access.',
		);
		expect(readFileSync(join(directory, 'AGENTS.md'), 'utf8')).not.toContain('Column tenancy');
	});

	test('CLI creates private API keys and preserves reproducible artifacts', async () => {
		const firstParent = temporaryDirectory();

		const secondParent = temporaryDirectory();

		const parents = [firstParent, secondParent];

		const log = spyOn(console, 'log').mockImplementation(() => {});

		const error = spyOn(console, 'error').mockImplementation(() => {});

		try {
			for (const parent of parents) {
				expect(
					await runCreateStrata(['app', '--yes', '--frontend=api', '--tenancy=rls'], parent),
				).toBe(0);
			}

			const first = join(firstParent, 'app');

			const second = join(secondParent, 'app');

			const env = readEnvironment(first);

			const other = readEnvironment(second);

			const keys = ['SIGNED_URL_SECRET', 'TOKEN_HASH_PEPPER'];

			const output = JSON.stringify([...log.mock.calls, ...error.mock.calls]);

			const sources = sourceFiles(first);

			const source = JSON.stringify(sources);

			for (const key of keys) {
				const value = env[key] ?? '';

				expect(/^[0-9a-f]{64}$/.test(value)).toBe(true);
				expect(value !== other[key]).toBe(true);
				expect(output.includes(value)).toBe(false);
				expect(source.includes(value)).toBe(false);
			}

			expect(new Set(keys.map((key) => env[key])).size).toBe(keys.length);
			expect(env.SESSION_SECRET).toBeUndefined();
			expect(env.CSRF_SECRET).toBeUndefined();
			expect(statSync(join(first, '.env')).mode & 0o777).toBe(0o600);
			expect(sources).toEqual(sourceFiles(second));
			expect(sources['.env.example']).toContain('TOKEN_HASH_PEPPER=dev-token-pepper-change-me');
			expect(sources['.strata/generator.json']).not.toContain('".env"');
			const production = {
				...env,
				APP_ENV: 'production',
				APP_URL: 'https://app.example.test',
				DATABASE_URL: 'postgres://runtime:private@localhost/app',
				MIGRATION_DATABASE_URL: 'postgres://owner:separate@localhost/app',
				TEST_DATABASE_URL: undefined,
				TEST_MIGRATION_DATABASE_URL: undefined,
				TEST_OPERATIONS_DATABASE_URL: undefined,
				MAIL_HOST: 'mail.example.test',
				MAIL_FROM: 'noreply@example.test',
				MAIL_DRIVER: 'smtp',
			};

			expect(() => assertProductionSecrets(production, { csrf: false })).toThrow(
				'OPERATIONS_DATABASE_URL',
			);
			expect(() =>
				assertProductionSecrets(
					{
						...production,
						OPERATIONS_DATABASE_URL: 'postgres://operations:dedicated@localhost/app',
					},
					{ csrf: false },
				),
			).not.toThrow();
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	});

	test('each frontend and auth stack generates one key for the selected HTTP features', () => {
		for (const frontend of FRONTENDS) {
			for (const auth of AUTH_STACKS) {
				const plan = compileStarterFeatures({ ...defaultLayers(), frontend, auth });

				const directory = temporaryDirectory();

				createProjectEnvironment(directory, 'app', plan);
				const env = readEnvironment(directory);

				const session = frontend === 'react' || auth.includes('cookie');

				expect(env.CSRF_SECRET).toBeUndefined();
				expect(plan.decisions.cookie).toBe(auth.includes('cookie'));
				expect(renderEnvExample('app', plan).includes('\nSESSION_SECRET=')).toBe(session);
				expect(renderEnvExample('app', plan)).not.toContain('\nCSRF_SECRET=');

				if (session) {
					expect(env.SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
					expect(csrfTokenOptionsFromEnvironment(env).secret).not.toBe(env.SESSION_SECRET);
				} else {
					expect(env.SESSION_SECRET).toBeUndefined();
				}
			}
		}
	});

	test('active optional keys use accepted formats and service credentials remain matched', () => {
		const layers = exampleAppLayers('strata-enterprise');

		layers.extras.oauthGithub = true;
		layers.extras.billing = true;
		const plan = compileStarterFeatures(layers);

		const directory = temporaryDirectory();

		const example = renderEnvExample('app', plan);

		createProjectEnvironment(directory, 'app', plan);
		const env = readEnvironment(directory);

		const keys = [
			'SESSION_SECRET',
			'TOKEN_HASH_PEPPER',
			'OAUTH_STATE_SECRET',
			'METRICS_TOKEN',
			'SCIM_BEARER_TOKEN',
		];

		for (const key of keys) {
			expect(/^[0-9a-f]{64}$/.test(env[key] ?? '')).toBe(true);
		}

		expect(new Set(keys.map((key) => env[key])).size).toBe(keys.length);
		expect(resolveFieldEncryptionKeyring(env)?.version).toBe(2);
		expect(env.FEATURE_FIELD_ENCRYPTION).toBe('false');
		expect(example).toContain('\nKMS_ENCRYPTION_KEYRING=\n');
		expect(env.CSRF_SECRET).toBeUndefined();
		expect(env.SIGNED_URL_SECRET).toBeUndefined();
		expect(env.JWT_SECRET).toBeUndefined();
		expect(env.STRIPE_WEBHOOK_SECRET).toBe('whsec_change-me');
		expect(env.GITHUB_CLIENT_SECRET).toBe('');
		for (const key of [
			'DATABASE_URL',
			'MIGRATION_DATABASE_URL',
			'OPERATIONS_DATABASE_URL',
			'REDIS_URL',
			'REDIS_PASSWORD',
		]) {
			expect(example.split('\n').includes(`${key}=${env[key]}`)).toBe(true);
		}
	});

	test('private MFA keyrings are independent, usable and kept out of source and output', () => {
		const plan = compileStarterFeatures(
			layersFromFlags(parseCreateStrataArgs(['app', '--yes', '--mfa'])),
		);

		const first = temporaryDirectory();

		const second = temporaryDirectory();

		const example = renderEnvExample('app', plan);

		const log = spyOn(console, 'log').mockImplementation(() => {});

		try {
			createProjectEnvironment(first, 'app', plan);
			createProjectEnvironment(second, 'app', plan);
			const env = readEnvironment(first);

			const other = readEnvironment(second);

			const config = JSON.parse(env.KMS_ENCRYPTION_KEYRING ?? 'null');

			const otherConfig = JSON.parse(other.KMS_ENCRYPTION_KEYRING ?? 'null');

			const encryptionKey = config.encryptionKeys.local;

			const lookupKey = config.lookupKey;

			for (const key of [encryptionKey, lookupKey]) {
				expect(/^[0-9a-f]{64}$/.test(key)).toBe(true);
				expect(example.includes(key)).toBe(false);
				expect(JSON.stringify(log.mock.calls).includes(key)).toBe(false);
			}

			expect(encryptionKey).not.toBe(lookupKey);
			expect(encryptionKey).not.toBe(otherConfig.encryptionKeys.local);
			expect(lookupKey).not.toBe(otherConfig.lookupKey);
			expect(config.version).toBe(2);
			// MFA is on unless FEATURE_MFA=false; the app's choice is a default in src/config/app.ts.
			expect(env.FEATURE_MFA).toBeUndefined();
			expect(createFieldEncryptionCodec(env).isFieldEncryptionEnabled()).toBe(false);
			const secrets = createMfaSecretCodec(env);

			expect(secrets.revealMfaSecret(secrets.protectMfaSecret('secret'))).toBe('secret');
			expect(statSync(join(first, '.env')).mode & 0o777).toBe(0o600);
			const parsedByBun = Bun.spawnSync(
				[
					process.execPath,
					'--env-file',
					join(first, '.env'),
					'-e',
					"import {createMfaSecretCodec} from '@getstrata/core/crypto/mfaSecret';" +
						'const codec=createMfaSecretCodec(process.env);' +
						"if(codec.revealMfaSecret(codec.protectMfaSecret('probe'))!=='probe')" +
						"throw new Error('Keyring roundtrip failed');",
				],
				{
					cwd: join(import.meta.dir, '../../..'),
					env: { PATH: process.env.PATH ?? '' },
					stdout: 'pipe',
					stderr: 'pipe',
				},
			);

			expect(parsedByBun.exitCode).toBe(0);
			expect(parsedByBun.stdout.byteLength).toBe(0);
			// dotenv (Bun) and Docker --env-file read every generated value identically.
			const readByBun = Bun.spawnSync(
				[
					process.execPath,
					'--env-file',
					join(first, '.env'),
					'-e',
					`console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(env))}.map((key) => [key, process.env[key]]))))`,
				],
				{ env: { PATH: process.env.PATH ?? '' }, stdout: 'pipe', stderr: 'pipe' },
			);

			expect(JSON.parse(readByBun.stdout.toString())).toEqual(env);
			createProjectEnvironment(first, 'app', plan);
			expect(readEnvironment(first).KMS_ENCRYPTION_KEYRING).toBe(env.KMS_ENCRYPTION_KEYRING);
		} finally {
			log.mockRestore();
		}

		const plain = temporaryDirectory();

		createProjectEnvironment(plain, 'plain', compileStarterFeatures(defaultLayers()));
		const env = readEnvironment(plain);

		expect(env.KMS_ENCRYPTION_KEYRING).toBeUndefined();
		expect(createFieldEncryptionCodec(env).isFieldEncryptionEnabled()).toBe(false);
		// MFA is on unless "false": an app without it says so in its config defaults, not .env.
		expect(() => createMfaSecretCodec(env)).toThrow('KMS_ENCRYPTION_KEYRING');
		expect(() => createMfaSecretCodec({ FEATURE_MFA: 'false', ...env })).not.toThrow();
	});

	test('exclusive creation preserves an existing environment and symlink target', () => {
		const plan = compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(['app', '--yes'])));

		const directory = temporaryDirectory();

		writeFileSync(join(directory, '.env'), 'EXISTING=keep\n');
		chmodSync(join(directory, '.env'), 0o640);
		createProjectEnvironment(directory, 'app', plan);
		expect(readFileSync(join(directory, '.env'), 'utf8')).toBe('EXISTING=keep\n');
		expect(statSync(join(directory, '.env')).mode & 0o777).toBe(0o640);

		const linked = temporaryDirectory();

		const target = join(directory, 'private.env');

		writeFileSync(target, 'PRIVATE=keep\n');
		symlinkSync(target, join(linked, '.env'));
		createProjectEnvironment(linked, 'app', plan);
		expect(readFileSync(target, 'utf8')).toBe('PRIVATE=keep\n');
	});

	test('environment creation reports write failures other than an existing file', () => {
		const plan = compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(['app', '--yes'])));

		const missing = join(temporaryDirectory(), 'missing');

		expect(() => createProjectEnvironment(missing, 'app', plan)).toThrow(
			expect.objectContaining({ code: 'ENOENT' }),
		);
		expect(existsSync(missing)).toBe(false);
	});
});
