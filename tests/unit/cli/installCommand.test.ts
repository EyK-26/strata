import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { CAPABILITIES, capability } from '../../../packages/strata-cli/src/capabilities.ts';
import { COMMAND_DEFINITIONS } from '../../../packages/strata-cli/src/commandDefinitions.ts';
import { installCommand } from '../../../packages/strata-cli/src/commands/install.ts';
import {
	addProperty,
	readFlag,
	switchOn,
} from '../../../packages/strata-cli/src/configProperty.ts';

// The definitions are imported for real, so they stand in for the framework functions.
const AUTH = `const defineAuth = (input) => input;

// defineAuth({ passkeys: true }) in a comment is not the call.
export default defineAuth({
  guards: ["session"],
  workspaceGrants: { owner: ["passkeys: false"] },
  passkeys: false,
  github: false,
  oidc: false,
  saml: false,
  scim: false,
});
`;

/** As a generated application writes it: an absent capability is off. */
const definition = (properties = '  frontend: "react",\n', declarations = '') =>
	`import auth from "./config/auth.ts";
const defineApplication = (input) => input;
${declarations}
export default defineApplication({
  name: "shop",
${properties}  auth,
});
`;

const APP = definition();

const roots: string[] = [];

function application(files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), 'strata-install-'));

	roots.push(root);

	for (const [file, content] of Object.entries({
		'src/config/auth.ts': AUTH,
		'src/app.ts': APP,
		'package.json': '{\n  "dependencies": {}\n}\n',
		'.env.example': 'APP_ENV=local\n',
		'.env': 'APP_ENV=local\n',
		...files,
	})) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), content);
	}

	const lines: string[] = [];

	const added: string[] = [];

	const read = (file: string) => readFileSync(join(root, file), 'utf8');

	return {
		root,
		lines,
		added,
		read,
		run: (...args: string[]) =>
			installCommand(root, args, {
				print: (line) => lines.push(line),
				add: async (dependency) => {
					added.push(dependency);
					// As `bun add` writes it, without the final newline.
					const manifest = JSON.parse(read('package.json'));

					const at = dependency.lastIndexOf('@');

					manifest.dependencies[dependency.slice(0, at)] = dependency.slice(at + 1);
					writeFileSync(join(root, 'package.json'), JSON.stringify(manifest, null, 2));

					return { exitCode: 0, output: '' };
				},
			}),
	};
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe('strata install', () => {
	test('adds the package, the settings and the flag, once', async () => {
		const app = application();

		await app.run('saml');

		expect(app.added).toEqual(['@node-saml/node-saml@^5.2.0']);
		expect(app.read('src/config/auth.ts')).toBe(AUTH.replace('saml: false', 'saml: true'));
		expect(app.read('package.json')).toEndWith('}\n');
		expect(app.read('.env.example')).toStartWith('APP_ENV=local\n');
		expect(app.read('.env.example')).toContain('\nSAML_IDP_CERT=\n');
		expect(app.read('.env')).toContain('\nSAML_IDP_CERT=\n');
		// Private values are generated for the local file only.
		expect(app.read('.env')).not.toContain('dev-oauth-state-secret');
		expect(app.lines).toEqual([
			'Installed saml.',
			'Set in .env: SAML_IDP_SSO_URL, SAML_IDP_CERT, SAML_SP_ENTITY_ID, SAML_ACS_URL, SAML_IDP_ISSUER',
		]);

		const files = ['src/config/auth.ts', 'package.json', '.env', '.env.example'];

		const before = files.map(app.read);

		app.lines.length = 0;
		await app.run('saml');

		expect(files.map(app.read)).toEqual(before);
		expect(app.added).toHaveLength(1);
		expect(app.lines[0]).toBe('saml: nothing to change.');
	});

	test('never changes a setting line that is already there', async () => {
		const app = application({
			'.env.example': 'OIDC_ISSUER=https://example.test\nOIDC_CLIENT_ID=shared',
			'.env': 'OIDC_ISSUER=https://mine.test\n',
		});

		await app.run('oidc');

		expect(app.read('.env.example')).toStartWith(
			'OIDC_ISSUER=https://example.test\nOIDC_CLIENT_ID=shared\n',
		);
		expect(app.read('.env.example').match(/^OIDC_ISSUER=/gm)).toHaveLength(1);
		expect(app.read('.env')).toStartWith('OIDC_ISSUER=https://mine.test\n');
		expect(app.read('.env').match(/^OIDC_ISSUER=/gm)).toHaveLength(1);
		expect(app.lines).toContain('Set in .env: OIDC_CLIENT_SECRET');
	});

	test('adds the token guard and leaves a missing .env to env:init', async () => {
		const app = application();

		rmSync(join(app.root, '.env'));
		await app.run('api-tokens');

		expect(app.read('src/config/auth.ts')).toContain('guards: ["api", "session"],');
		expect(app.added).toEqual([]);
		expect(app.read('.env.example')).toContain('API_TOKEN_DEFAULT_EXPIRY_DAYS=30');
		expect(app.lines).toContain('Run bun strata env:init to create .env.');
	});

	test('says which element to add while no page holds the manage panel', async () => {
		const login = '<div data-passkeys="login" />';

		const without = application({ 'resources/js/pages/auth/login.tsx': login });

		await without.run('passkeys');

		const told = without.lines.join('\n');

		expect(told).toContain('resources/js/pages/home.tsx');
		expect(told).toContain('<div data-passkeys="manage"');
		expect(told).toContain('<script defer src="/_strata/passkeys.js">');

		const held = application({
			'resources/js/pages/account.tsx': '<div data-passkeys="manage" />',
		});

		await held.run('passkeys');

		expect(held.lines.join('\n')).not.toContain('data-passkeys');

		const api = application({ 'src/app.ts': definition('') });

		await api.run('passkeys');

		expect(api.lines.join('\n')).not.toContain('data-passkeys');
	});

	test('changes nothing when bun add fails', async () => {
		const app = application();

		const files = ['src/config/auth.ts', 'package.json', '.env', '.env.example'];

		const before = files.map(app.read);

		await expect(
			installCommand(app.root, ['passkeys'], {
				add: async () => ({ exitCode: 1, output: 'error: registry unreachable' }),
			}),
		).rejects.toThrow('nothing else changed.\nerror: registry unreachable');
		expect(files.map(app.read)).toEqual(before);
	});

	test.each([
		['spread', AUTH.replace('  oidc: false,', '  oidc: false,\n  ...overrides,')],
		['an expression', AUTH.replace('oidc: false', 'oidc: process.env.SSO === "on"')],
		['no property', AUTH.replace('  oidc: false,\n', '')],
		['no call', 'const settings = { guards: ["session"] };\nexport default settings;\n'],
	])('fails with the line and leaves auth.ts alone with %s', async (_shape, source) => {
		const config = `const overrides = {};\n${source}`;

		const app = application({ 'src/config/auth.ts': config });

		await expect(app.run('oidc')).rejects.toThrow(
			'Prepared oidc; it is not on yet. Set this inside defineAuth({ ... }) in src/config/auth.ts:  oidc: true,',
		);

		expect(app.read('src/config/auth.ts')).toBe(config);
		expect(app.lines).not.toContain('Installed oidc.');
		// What it could prepare is there for the edit to work.
		expect(app.read('.env')).toContain('OIDC_ISSUER=');
	});

	test('names the guards line when they are computed', async () => {
		const app = application({
			'src/config/auth.ts': `const sharedGuards = ["session"];\n${AUTH.replace('["session"]', 'sharedGuards')}`,
		});

		await expect(app.run('api-tokens')).rejects.toThrow('guards: ["api", "session"],');
	});

	test.each([
		['.env', 'A=1\nA=2\n', '.env: Duplicate environment setting: A'],
		['.env.example', 'A=1\nA=2\n', '.env.example: Duplicate environment setting: A'],
		['package.json', '{', 'package.json: '],
	])('reads %s before it writes anything', async (file, content, message) => {
		const app = application({ [file]: content });

		const files = ['src/config/auth.ts', 'package.json', '.env', '.env.example'];

		const before = files.map(app.read);

		await expect(app.run('passkeys')).rejects.toThrow(message);
		expect(files.map(app.read)).toEqual(before);
		expect(app.added).toEqual([]);
	});

	test.each([
		['github', { 'src/app.ts': definition('') }, 'React'],
		['oidc', { 'src/config/auth.ts': AUTH.replace('["session"]', '["api"]') }, '"session" guard'],
		[
			'passkeys',
			{ 'src/config/auth.ts': AUTH.replace('  oidc', '  mfa: false,\n  oidc') },
			'needs "mfa"',
		],
	])('refuses %s where the application could not boot', async (name, files, message) => {
		const app = application(files);

		const before = app.read('.env.example');

		await expect(app.run(name)).rejects.toThrow(message);
		expect(app.added).toEqual([]);
		expect(app.read('.env.example')).toBe(before);
	});

	test('writes the SCIM tables only for a schema written without them', async () => {
		const schema = (options: string) =>
			`export default createAccountSchemaMigration("0001_account_schema", {\n  ${options},\n});\n`;

		const app = application({
			'src/db/migrations/0001_account_schema.ts': schema('rls: false'),
			'src/db/migrations/0007_notes.ts': '',
			'src/models/User.ts': '  tenant_id: field.number(),\n',
		});

		await app.run('scim');

		expect(app.read('src/db/migrations/0008_scim_schema.ts')).toContain(
			'createScimSchemaMigration("0008_scim_schema")',
		);
		expect(app.lines).toContain(
			'Run bun strata migrate to apply src/db/migrations/0008_scim_schema.ts.',
		);
		app.lines.length = 0;
		await app.run('scim');
		expect(app.lines).toEqual(['scim: nothing to change.']);

		for (const options of ['rls: true', 'rls: false, scim: true']) {
			const covered = application({
				...(options === 'rls: true' ? { 'src/app.ts': definition('  tenancy: "rls",\n') } : {}),
				'src/db/migrations/0001_account_schema.ts': schema(options),
				'src/models/User.ts': '  tenant_id: field.number(),\n',
			});

			await covered.run('scim');
			expect(covered.lines).toEqual(['Installed scim.']);
		}
	});

	test('lists each capability and whether it is on', async () => {
		const app = application({
			'src/config/auth.ts': `const isStaging = false;\n${AUTH.replace(
				'github: false',
				'github: true',
			).replace('saml: false', 'saml: isStaging')}`,
		});

		await app.run();

		expect(app.lines.map((line) => line.split(/ {2,}/).slice(0, 2))).toEqual([
			['api-tokens', 'off'],
			['passkeys', 'off'],
			['github', 'on'],
			['oidc', 'off'],
			['saml', 'off (in code)'],
			['scim', 'off'],
			['billing', 'off'],
			['webhooks', 'off'],
		]);
	});

	test('refuses an unknown capability and a directory without an auth config', async () => {
		const app = application();

		await expect(app.run('billing-exports')).rejects.toThrow(
			'Unknown capability: billing-exports. Choose one of: api-tokens',
		);
		await expect(app.run('biling')).rejects.toThrow('Did you mean billing?');
		rmSync(join(app.root, 'src/app.ts'));
		await expect(app.run()).rejects.toThrow('in the application directory');
	});
});

describe('configuration property edits', () => {
	const call = (body: string) => `defineAuth({${body}})`;

	test('reads only the property of the call itself', () => {
		const read = (body: string) => readFlag(call(body), 'defineAuth', 'oidc');

		expect(read(' nested: { oidc: true } ')).toBe('absent');
		expect(read(' note: `oidc: true`, /* oidc: true */ ')).toBe('absent');
		expect(read(" 'oidc': true ")).toBe('on');
		expect(read(' oidc: { issuer } ')).toBe('on');
		expect(read(' oidc ')).toBe('code');
		expect(read(' oidc: false, oidc: true ')).toBe('code');
		// Only a spread after the property can override what is written.
		expect(read(' ...settings, oidc: false ')).toBe('off');
		expect(read(' oidc: false, ...settings ')).toBe('code');
		expect(read(' ...settings ')).toBe('code');
		expect(readFlag(`${call('')}; ${call('')}`, 'defineAuth', 'oidc')).toBe('code');
		expect(readFlag('defineAuth({ oidc: true', 'defineAuth', 'oidc')).toBe('code');
	});

	test('edits only the value', () => {
		expect(switchOn(call('\n\toidc:  false // later\n'), 'defineAuth', 'oidc')).toBe(
			call('\n\toidc:  true // later\n'),
		);
		expect(switchOn(call(" guards: ['session'] "), 'defineAuth', 'guards', 'api')).toBe(
			call(" guards: ['api', 'session'] "),
		);
		expect(switchOn(call(' guards: [] '), 'defineAuth', 'guards', 'api')).toBe(
			call(' guards: ["api"] '),
		);
		expect(switchOn(call(' guards: ["api"] '), 'defineAuth', 'guards', 'api')).toBeUndefined();
		expect(switchOn(call(' guards: [first] '), 'defineAuth', 'guards', 'api')).toBeUndefined();
	});
});

describe('strata install scim and the users model', () => {
	const model =
		'export class User extends defineModel({\n  fields: {\n    id: field.number(),\n  },\n}) {}\n';

	test('declares tenant_id on the users model, once', async () => {
		const app = application({ 'src/models/User.ts': model });

		await app.run('scim');
		await app.run('scim');

		expect(app.read('src/models/User.ts')).toBe(
			model.replace(
				'    id: field.number(),\n',
				'    tenant_id: field.number(),\n    id: field.number(),\n',
			),
		);
	});

	test('declares it on an account model without columns of its own', async () => {
		const generated =
			'import { defineAccountModel, type ModelAttributes } from "@getstrata/core/database/model";\n\nclass User extends defineAccountModel({ fields: {} }) {}\n';

		const app = application({ 'src/models/User.ts': generated });

		await app.run('scim');

		expect(app.read('src/models/User.ts')).toBe(
			'import {\n  defineAccountModel,\n  field,\n  type ModelAttributes,\n} from "@getstrata/core/database/model";\n\nclass User extends defineAccountModel({\n  fields: { tenant_id: field.number() },\n}) {}\n',
		);
	});

	test('leaves an import that already has field', async () => {
		const owning =
			'import { defineAccountModel, field } from "@getstrata/core/database/model";\n\nclass User extends defineAccountModel({\n  fields: {\n    name: field.string(),\n  },\n}) {}\n';

		const app = application({ 'src/models/User.ts': owning });

		await app.run('scim');

		expect(app.read('src/models/User.ts')).toBe(
			owning.replace('  fields: {\n', '  fields: {\n    tenant_id: field.number(),\n'),
		);
	});

	test('names the step for a users model it does not recognise', async () => {
		const restructured = model.replace(/fields: \{[^}]*\},/, 'fields: declared,');

		const app = application({ 'src/models/User.ts': restructured });

		await app.run('scim');

		expect(app.read('src/models/User.ts')).toBe(restructured);
		expect(app.lines).toContain('Add tenant_id: field.number() to the fields of your users model.');
	});
});

describe('strata install billing and webhooks', () => {
	test.each([
		['billing', 'createBillingSchemaMigration', 'none', false],
		['webhooks', 'createWebhooksSchemaMigration', 'rls', true],
	])(
		'%s switches the application definition and writes its migration once',
		async (name, factory, _tenancy, rls) => {
			const app = application({
				'src/app.ts': definition(rls ? '  tenancy: "rls",\n' : ''),
				// Naming the factory in a comment is not calling it.
				'src/db/migrations/0003_notes.ts': `// ${factory}("x")\n/* ${factory}() */\n`,
			});

			await app.run(name);

			const file = `src/db/migrations/0004_${name}_schema.ts`;

			expect(app.read(file)).toContain(
				`export default ${factory}("0004_${name}_schema", {\n  rls: ${rls},\n});`,
			);
			expect(app.read('src/app.ts')).toBe(
				definition(rls ? '  tenancy: "rls",\n' : '').replace(
					'  auth,\n',
					`  auth,\n  ${name}: true,\n`,
				),
			);
			expect(app.lines).toContain(`Run bun strata migrate to apply ${file}.`);
			app.lines.length = 0;

			await app.run(name);
			expect(app.lines).toContain(`${name}: nothing to change.`);
		},
	);

	test('turns on a capability the definition names as off', async () => {
		const app = application({ 'src/app.ts': definition('  billing: false,\n') });

		await app.run('billing');
		expect(app.read('src/app.ts')).toBe(definition('  billing: true,\n'));
	});

	test('keeps an application handler and names the line for a definition it cannot edit', async () => {
		const handled = definition('  billing: { onEvent },\n', 'const onEvent = () => {};');

		const app = application({ 'src/app.ts': handled });

		await app.run('billing');
		expect(app.read('src/app.ts')).toBe(handled);

		for (const body of ['...definition', 'webhooks: false, ...definition', 'webhooks: enabled']) {
			const source = `const defineApplication = (input) => input;
const definition = { name: "shop", auth: {} };
const enabled = false;
export default defineApplication({ auth: {}, ${body} });
`;

			const computed = application({ 'src/app.ts': source });

			await expect(computed.run('webhooks')).rejects.toThrow(
				'Prepared webhooks; it is not on yet. Set this inside defineApplication({ ... }) in src/app.ts:  webhooks: true,',
			);
			expect(computed.read('src/app.ts')).toBe(source);
		}
	});
});

describe('strata install as the CLI runs it', () => {
	test('lists through the command definition', async () => {
		const app = application();

		const definition = COMMAND_DEFINITIONS.find((command) => command.name === 'install');

		const log = spyOn(console, 'log').mockImplementation(() => undefined);

		try {
			if (!definition || !('handler' in definition)) {
				throw new Error('The install command has no handler.');
			}

			const load = definition.handler({ root: app.root } as never, 'cli') as () => Promise<
				() => Promise<void>
			>;

			await (
				await load()
			)();
			expect(log.mock.calls.flat().join('\n')).toContain('passkeys');
		} finally {
			log.mockRestore();
		}
	});

	test('runs bun add in the application and shows why it failed', async () => {
		// Nothing listens there, so the package cannot be fetched.
		const app = application({
			'bunfig.toml': '[install]\nregistry = "http://127.0.0.1:9/"\ncache = { disable = true }\n',
		});

		await expect(installCommand(app.root, ['passkeys'])).rejects.toThrow('@simplewebauthn/server');
	}, 30_000);

	test('knows no capability outside its list', () => {
		// @ts-expect-error Names come from the command line.
		expect(() => capability('payments')).toThrow('Unknown capability: payments');
	});
});

test('a property is not added to a call that is not there', () => {
	const other = 'export const settings = {};\n';

	expect(addProperty(other, 'defineApplication', 'billing', 'true')).toBe(other);
});

describe('strata install reads the loaded definition', () => {
	const names = CAPABILITIES.map(({ name }) => name);

	/** Every choice written so that only its value says what it is. */
	const shorthand = (choices: string) => definition('  tenancy,\n  frontend,\n', choices);

	const migrations = {
		'src/db/migrations/0001_framework.ts': '',
		'src/db/migrations/0002_account_schema.ts':
			'createAccountSchemaMigration("0002_account_schema", { rls: true, scim: true });\n',
		'src/models/User.ts': '  tenant_id: field.number(),\n',
	};

	test.each(names)('%s follows a tenancy and frontend written as shorthand', async (name) => {
		const app = application({
			...migrations,
			'src/app.ts': shorthand('const tenancy = "rls";\nconst frontend = "react";'),
		});

		await app.run(name);

		const written = readdirSync(join(app.root, 'src/db/migrations')).filter(
			(file) => !(`src/db/migrations/${file}` in migrations),
		);

		const { migration } = capability(name);

		// The account schema of a tenancy application already holds the SCIM table.
		expect(written).toHaveLength(migration && name !== 'scim' ? 1 : 0);
		for (const file of written) {
			expect(app.read(`src/db/migrations/${file}`)).toContain('rls: true');
		}
	});

	test.each(['github', 'oidc', 'saml'])(
		'%s is refused where the shorthand frontend is not React',
		async (name) => {
			const app = application({
				'src/app.ts': shorthand('const tenancy = undefined;\nconst frontend = undefined;'),
			});

			await expect(app.run(name)).rejects.toThrow('needs the React frontend');
		},
	);

	test.each([
		['oidc', 'const guards = ["api"];', 'guards', '"session" guard'],
		['passkeys', 'const mfa = false;', 'mfa', 'needs "mfa"'],
	])('%s is refused by a setting written as shorthand', async (name, declared, key, message) => {
		const config =
			key === 'guards'
				? AUTH.replace('guards: ["session"]', 'guards')
				: AUTH.replace('  oidc', '  mfa,\n  oidc');

		const app = application({ 'src/config/auth.ts': `${declared}\n${config}` });

		await expect(app.run(name)).rejects.toThrow(message);
		expect(app.added).toEqual([]);
	});

	test('a capability already on through a shorthand is not asked for again', async () => {
		const app = application({
			'src/app.ts': definition('  billing,\n', 'const billing = true;'),
			'src/config/auth.ts': `const github = true;\n${AUTH.replace('github: false', 'github')}`,
		});

		await app.run();

		expect(app.lines.filter((line) => / on /.test(line)).map((line) => line.split(' ')[0])).toEqual(
			['github', 'billing'],
		);
		app.lines.length = 0;
		await app.run('billing');
		expect(app.lines).toContain('Installed billing.');
		expect(app.lines).toContain('src/app.ts sets billing in code: it is on in this environment.');
		expect(app.read('src/app.ts')).toBe(definition('  billing,\n', 'const billing = true;'));
	});

	test.each([...names, undefined])(
		'%s is refused without accounts, before anything is written',
		async (name) => {
			const app = application({
				'src/app.ts': 'export default { name: "shop", frontend: "react" };\n',
			});

			const files = ['src/app.ts', 'package.json', '.env', '.env.example'];

			const before = files.map(app.read);

			await expect(app.run(...(name ? [name] : []))).rejects.toThrow(
				'needs accounts: give defineApplication in src/app.ts an "auth" made by defineAuth',
			);
			expect(files.map(app.read)).toEqual(before);
			expect(app.added).toEqual([]);
		},
	);

	test.each([
		['  tenancy: "rls",\n', 'false', 'has tenancy "rls" in this environment'],
		['', 'true', 'does not have tenancy "rls" in this environment'],
	])(
		'tenancy %j over tables written with rls: %s is refused',
		async (tenancy, written, message) => {
			const app = application({
				'src/app.ts': definition(tenancy),
				'src/db/migrations/0001_framework.ts': `export default createFrameworkSchemaMigration("0001_framework", {
  rls: ${written},
});
`,
			});

			const files = ['src/app.ts', 'package.json', '.env', '.env.example'];

			const before = files.map(app.read);

			await expect(app.run('webhooks')).rejects.toThrow(message);
			expect(files.map(app.read)).toEqual(before);
			expect(readdirSync(join(app.root, 'src/db/migrations'))).toEqual(['0001_framework.ts']);
		},
	);

	test('a definition that does not load is refused, not guessed at', async () => {
		const app = application({ 'src/app.ts': 'throw new Error("broken");\n' });

		const before = app.read('.env.example');

		await expect(app.run('billing')).rejects.toThrow('Cannot load src/app.ts');
		expect(app.read('.env.example')).toBe(before);
	});

	test('a capability without its auth file names the call to write there', async () => {
		const app = application({
			'src/app.ts': 'export default { name: "shop", auth: { guards: ["session"] } };\n',
		});

		rmSync(join(app.root, 'src/config/auth.ts'));
		await expect(app.run('oidc')).rejects.toThrow('write the defineAuth call');
	});
});
