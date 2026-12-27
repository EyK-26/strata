import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CAPABILITIES, type Capability, renderCapabilityMigration } from '../capabilities.ts';
import { addProperty, readFlag, switchOn } from '../configProperty.ts';
import { environmentAddition, exampleAddition, settingValues } from '../environmentFile.ts';
import { definitionChoices } from '../resolveApp.ts';
import { withoutComments } from '../sourceText.ts';
import { closest } from '../suggest.ts';

const AUTH_CONFIG = 'src/config/auth.ts';

const APPLICATION = 'src/app.ts';

const MIGRATIONS = 'src/db/migrations';

interface InstallPorts {
	/** Runs `bun add`; a non-zero exit code aborts the installation with its output. */
	readonly add: (dependency: string, root: string) => Promise<{ exitCode: number; output: string }>;
	readonly print: (line: string) => void;
}

const ports: InstallPorts = {
	async add(dependency, root) {
		const child = Bun.spawn([process.execPath, 'add', dependency], {
			cwd: root,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);

		return { exitCode, output: `${stdout}${stderr}`.trim() };
	},
	print: (line) => console.log(line),
};

function source(root: string, file: string): string | undefined {
	const path = join(root, file);

	return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** Parse what installation will add to, so that a broken file stops it before the first write. */
function parsed<T>(file: string, parse: () => T): T {
	try {
		return parse();
	} catch (error) {
		throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function assertReadable(root: string): void {
	for (const file of ['.env.example', '.env']) {
		parsed(file, () => settingValues(source(root, file) ?? ''));
	}
}

/**
 * What the loaded definition selects. Refused without accounts, which every capability needs;
 * a definition that does not load throws, so nothing is ever assumed about it.
 */
async function accountChoices(root: string, subject: string) {
	const choices = await definitionChoices(root);

	if (!choices) {
		throw new Error(`No ${APPLICATION} here. Run bun strata install in the application directory.`);
	}

	const { auth } = choices;

	if (!auth) {
		throw new Error(
			`${subject} needs accounts: give defineApplication in ${APPLICATION} an "auth" made by defineAuth, then run this again.`,
		);
	}

	return { ...choices, auth };
}

function guards(auth: AccountChoices['auth']): readonly unknown[] {
	return Array.isArray(auth.guards) ? auth.guards : [];
}

type AccountChoices = Awaited<ReturnType<typeof accountChoices>>;

/** Whether the definition has the capability on, however its source writes that. */
function isOn({ definition, auth }: AccountChoices, { application, flag }: Capability): boolean {
	const settings = application ? definition : auth;

	return flag.item ? guards(auth ?? {}).includes(flag.item) : Boolean(settings?.[flag.property]);
}

/** The call that holds a capability's switch, and the file it is in. */
function switchOf(root: string, { application }: Capability) {
	const file = application ? APPLICATION : AUTH_CONFIG;

	const call = application ? 'defineApplication' : 'defineAuth';

	const config = source(root, file);

	if (config === undefined) {
		throw new Error(`No ${file} here: write the ${call} call of the application there.`);
	}

	return { file, call, config };
}

async function listCapabilities(root: string, print: InstallPorts['print']): Promise<void> {
	const choices = await accountChoices(root, 'bun strata install');

	for (const entry of CAPABILITIES) {
		const { call, config } = switchOf(root, entry);

		const state = readFlag(config, call, entry.flag.property, entry.flag.item);

		const label = `${isOn(choices, entry) ? 'on' : 'off'}${state === 'code' ? ' (in code)' : ''}`;

		print(`${entry.name.padEnd(12)}${label.padEnd(15)}${entry.summary}`);
	}
}

/** Refused before anything changes: the application could not boot with the capability on. */
function assertSupported(
	{ views, auth }: AccountChoices,
	{ name, browser, needs }: Capability,
): void {
	if (browser) {
		if (!views) {
			throw new Error(`${name} signs in through the browser and needs the React frontend.`);
		}

		if (!guards(auth).includes('session')) {
			throw new Error(`${name} needs the "session" guard in ${AUTH_CONFIG}.`);
		}
	}

	for (const setting of needs ?? []) {
		if (auth[setting] === false) {
			throw new Error(`${name} needs "${setting}", which ${AUTH_CONFIG} turns off.`);
		}
	}
}

function hasDependency(root: string, name: string): boolean {
	const pkg: { dependencies?: Record<string, string> } = parsed('package.json', () =>
		JSON.parse(source(root, 'package.json') ?? '{}'),
	);

	return Object.hasOwn(pkg.dependencies ?? {}, name);
}

/**
 * A definition can read its tenancy from the environment, and this process has only one. The
 * application's own schema says which one its tables were made for.
 */
function assertTenancyOfSchema(schemas: string, rls: boolean): void {
	const [, written] =
		/createFrameworkSchemaMigration\([^)]*\brls\s*:\s*(true|false)/.exec(schemas) ?? [];

	if (written !== undefined && written !== String(rls)) {
		throw new Error(
			`${APPLICATION} ${rls ? 'has' : 'does not have'} tenancy "rls" in this environment, but the tables in ${MIGRATIONS} were written ${written === 'true' ? 'with' : 'without'} it. Run this with the environment the application runs with.`,
		);
	}
}

/**
 * The migration file for the capability's tables, unless one is there. SCIM needs one only in
 * an application without tenancy, whose account schema was written without its table.
 */
function migrationFor(
	root: string,
	{ name, migration }: Capability,
	rls: boolean,
): { file: string; content: string } | undefined {
	if (!migration || !existsSync(join(root, MIGRATIONS))) {
		return;
	}

	const files = readdirSync(join(root, MIGRATIONS));

	const schemas = files
		.map((file) => withoutComments(source(root, `${MIGRATIONS}/${file}`) ?? ''))
		.join('\n');

	assertTenancyOfSchema(schemas, rls);

	// Without tenancy the account schema holds the SCIM table only when it says so.
	const written =
		schemas.includes(`${migration.factory}(`) ||
		(name === 'scim' &&
			(rls ||
				!schemas.includes('createAccountSchemaMigration(') ||
				/createAccountSchemaMigration\([^)]*\bscim\s*:\s*true/.test(schemas)));

	if (written) {
		return;
	}

	const next = Math.max(0, ...files.map((file) => Number.parseInt(file, 10) || 0)) + 1;

	const file = `${String(next).padStart(4, '0')}_${migration.suffix}`;

	return {
		file: `${MIGRATIONS}/${file}.ts`,
		content: renderCapabilityMigration(migration, file, name === 'scim' ? undefined : { rls }),
	};
}

const USER_MODEL = 'src/models/User.ts';

/** The import with `field` among its names, laid out as the application's format check wants it. */
function importingField(model: string): string {
	return model.replace(
		/import\s*\{([^}]*)\}\s*from\s*["']@getstrata\/framework\/model["'];/,
		(statement, list: string) => {
			const names = list.split(',').flatMap((name) => name.trim() || []);

			if (names.includes('field')) {
				return statement;
			}

			names.splice(names.indexOf('defineAccountModel') + 1, 0, 'field');

			const from = '} from "@getstrata/framework/model";';

			const line = `import { ${names.join(', ')} ${from}`;

			return line.length <= 80 ? line : `import {\n  ${names.join(',\n  ')},\n${from}`;
		},
	);
}

/** `tenant_id` added to the `fields` of the users model, or undefined when it cannot be. */
function withTenantField(model: string): string | undefined {
	const generated = /defineAccountModel\(\{\s*fields:\s*\{\s*\}\s*\}\)/;

	const open = /^([ \t]*)fields:\s*\{(\r?\n)/m;

	const edited = generated.test(model)
		? model.replace(generated, 'defineAccountModel({\n  fields: { tenant_id: field.number() },\n})')
		: open.test(model)
			? model.replace(open, '$&$1  tenant_id: field.number(),$2')
			: undefined;

	return edited === undefined ? undefined : importingField(edited);
}

/**
 * SCIM writes each account's workspace, so the users model declares `tenant_id`. `content` is
 * set when it can be added; otherwise the developer adds it.
 */
function userModelFor(root: string, { name }: Capability): { content?: string } | undefined {
	const model = source(root, USER_MODEL);

	if (name !== 'scim' || (model !== undefined && /\btenant_id\s*:/.test(withoutComments(model)))) {
		return;
	}

	return { content: model === undefined ? undefined : withTenantField(model) };
}

/** Add the settings the capability lacks to `.env.example`, then to an existing `.env`. */
function addSettings(root: string, { env }: Capability): boolean {
	const example = source(root, '.env.example') ?? '';

	const addition = exampleAddition(example, env);

	if (addition) {
		writeFileSync(join(root, '.env.example'), example + addition);
	}

	const local = source(root, '.env');

	if (local === undefined) {
		return addition !== '';
	}

	const { addition: missing } = environmentAddition(
		example + addition,
		local,
		new Set(settingValues(env.join('\n')).keys()),
	);

	if (missing) {
		writeFileSync(join(root, '.env'), local + missing);
	}

	return addition !== '' || missing !== '';
}

const MANAGE_PANEL = `<div data-passkeys="manage" dangerouslySetInnerHTML={{ __html: "" }} />
<script defer src="/_strata/passkeys.js"></script>`;

/** Signing in with a passkey needs one, and only the panel lets a user add it. */
function hasManagePanel(root: string): boolean {
	const pages = join(root, 'resources/js');

	return (
		existsSync(pages) &&
		Array.from(new Bun.Glob('**/*.{tsx,jsx}').scanSync({ cwd: pages })).some((file) =>
			/data-passkeys=["']manage["']/.test(readFileSync(join(pages, file), 'utf8')),
		)
	);
}

async function installCapability(
	root: string,
	entry: Capability,
	{ add, print }: InstallPorts,
): Promise<void> {
	const { name, dependency, flag, required } = entry;

	const choices = await accountChoices(root, name);

	const { file, call, config } = switchOf(root, entry);

	assertSupported(choices, entry);
	assertReadable(root);

	const migration = migrationFor(root, entry, choices.rls);

	const state = readFlag(config, call, flag.property, flag.item);

	const on = isOn(choices, entry);

	// The application definition names only the capabilities it has.
	const unnamed = !on && entry.application && state === 'absent';

	const edited = unnamed
		? addProperty(config, call, flag.property, 'true')
		: switchOn(config, call, flag.property, flag.item);

	const addsDependency = dependency !== undefined && !hasDependency(root, dependency.name);

	if (dependency && addsDependency) {
		const manifest = source(root, 'package.json') ?? '';

		const result = await add(`${dependency.name}@${dependency.range}`, root);

		if (result.exitCode !== 0) {
			throw new Error(`bun add ${dependency.name} failed; nothing else changed.\n${result.output}`);
		}

		// `bun add` drops the final newline, which the app's format check keeps.
		const added = source(root, 'package.json');

		if (added && manifest.endsWith('\n') && !added.endsWith('\n')) {
			writeFileSync(join(root, 'package.json'), `${added}\n`);
		}
	}

	const addedSettings = addSettings(root, entry);

	const userModel = userModelFor(root, entry);

	if (migration) {
		writeFileSync(join(root, migration.file), migration.content, { flag: 'wx' });
	}

	if (userModel?.content !== undefined) {
		writeFileSync(join(root, USER_MODEL), userModel.content);
	}

	if (edited !== undefined) {
		writeFileSync(join(root, file), edited);
	}

	const changed =
		addsDependency ||
		addedSettings ||
		migration !== undefined ||
		userModel?.content !== undefined ||
		edited !== undefined;

	// A switch written as code is the developer's to change.
	const byHand = !on && !unnamed && (state === 'absent' || state === 'code');

	if (!byHand) {
		print(changed ? `Installed ${name}.` : `${name}: nothing to change.`);
	}

	if (on && state === 'code') {
		print(`${file} sets ${flag.property} in code: it is on in this environment.`);
	}

	if (userModel && userModel.content === undefined) {
		print('Add tenant_id: field.number() to the fields of your users model.');
	}

	const values = settingValues(source(root, '.env') ?? source(root, '.env.example') ?? '');

	const empty = required.filter((key) => !values.get(key));

	if (empty.length > 0) {
		print(`Set in .env: ${empty.join(', ')}`);
	}

	if (source(root, '.env') === undefined) {
		print('Run bun strata env:init to create .env.');
	}

	if (migration) {
		print(`Run bun strata migrate to apply ${migration.file}.`);
	}

	if (name === 'passkeys' && choices.views && !hasManagePanel(root)) {
		print(
			`No page lets users add a passkey. Put this on a page signed-in users see, such as resources/js/pages/home.tsx:\n${MANAGE_PANEL}`,
		);
	}

	if (byHand) {
		const line = flag.item
			? `${flag.property}: ["${flag.item}", "session"],`
			: `${flag.property}: true,`;

		throw new Error(
			`Prepared ${name}; it is not on yet. Set this inside ${call}({ ... }) in ${file}:  ${line}`,
		);
	}
}

/** `bun strata install [capability]`: switch a capability on in an existing application. */
export async function installCommand(
	root: string,
	args: readonly string[],
	overrides: Partial<InstallPorts> = {},
): Promise<void> {
	const effects = { ...ports, ...overrides };

	const [requested] = args;

	if (requested === undefined) {
		await listCapabilities(root, effects.print);

		return;
	}

	const names = CAPABILITIES.map(({ name }) => name);

	const entry = CAPABILITIES.find(({ name }) => name === requested);

	if (!entry) {
		const [suggestion] = closest(requested, names);

		throw new Error(
			`Unknown capability: ${requested}.${suggestion ? ` Did you mean ${suggestion}?` : ''} Choose one of: ${names.join(', ')}.`,
		);
	}

	await installCapability(root, entry, effects);
}
