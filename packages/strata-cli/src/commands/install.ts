import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CAPABILITIES, type Capability, renderCapabilityMigration } from '../capabilities.ts';
import { readFlag, switchOn, withoutComments } from '../configProperty.ts';
import { environmentAddition, exampleAddition, settingValues } from '../environmentFile.ts';
import { closest } from '../suggest.ts';

const AUTH_CONFIG = 'src/config/auth.ts';

const APP_CONFIG = 'src/config/app.ts';

const APPLICATION = 'src/bootstrap/createApp.ts';

const MIGRATIONS = 'src/db/migrations';

export interface InstallPorts {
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

/** The call that holds a capability's switch, and the file it is in. */
function switchOf(root: string, { application }: Capability) {
	const file = application ? APPLICATION : AUTH_CONFIG;

	const call = application ? 'defineApp' : 'defineAuth';

	const config = source(root, file);

	if (config === undefined) {
		throw new Error(`No ${file} here. Run bun strata install in the application directory.`);
	}

	return { file, call, config };
}

function listCapabilities(root: string, print: InstallPorts['print']): void {
	for (const entry of CAPABILITIES) {
		const { call, config } = switchOf(root, entry);

		const state = readFlag(config, call, entry.flag.property, entry.flag.item);

		const label = state === 'on' ? 'on' : state === 'code' ? 'set by code' : 'off';

		print(`${entry.name.padEnd(12)}${label.padEnd(13)}${entry.summary}`);
	}
}

/** Refused before anything changes: the application could not boot with the capability on. */
function assertSupported(root: string, { name, browser, needs }: Capability): void {
	const config = source(root, AUTH_CONFIG) ?? '';

	if (browser) {
		if (/\bfrontend["']?\s*:\s*["']api["']/.test(source(root, APP_CONFIG) ?? '')) {
			throw new Error(`${name} signs in through the browser and needs the React frontend.`);
		}

		if (readFlag(config, 'defineAuth', 'guards', 'session') === 'off') {
			throw new Error(`${name} needs the "session" guard in ${AUTH_CONFIG}.`);
		}
	}

	for (const setting of needs ?? []) {
		if (readFlag(config, 'defineAuth', setting) === 'off') {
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
 * The migration file for the capability's tables, unless one is there. SCIM needs one only in
 * an application without tenancy, whose account schema was written without its table.
 */
function migrationFor(
	root: string,
	{ name, migration }: Capability,
): { file: string; content: string } | undefined {
	if (!migration || !existsSync(join(root, MIGRATIONS))) {
		return;
	}

	const files = readdirSync(join(root, MIGRATIONS));

	const schemas = files
		.map((file) => withoutComments(source(root, `${MIGRATIONS}/${file}`) ?? ''))
		.join('\n');

	const written =
		schemas.includes(`${migration.factory}(`) ||
		(name === 'scim' &&
			!(
				/createAccountSchemaMigration\([^)]*\brls\s*:\s*false/.test(schemas) &&
				!/createAccountSchemaMigration\([^)]*\bscim\s*:\s*true/.test(schemas)
			));

	if (written) {
		return;
	}

	const next = Math.max(0, ...files.map((file) => Number.parseInt(file, 10) || 0)) + 1;

	const file = `${String(next).padStart(4, '0')}_${migration.suffix}`;

	const rls = /\btenancy["']?\s*:\s*["']rls["']/.test(source(root, APP_CONFIG) ?? '');

	return {
		file: `${MIGRATIONS}/${file}.ts`,
		content: renderCapabilityMigration(migration, file, name === 'scim' ? undefined : { rls }),
	};
}

const USER_MODEL = 'src/models/User.ts';

/**
 * SCIM writes each account's workspace, so the users model declares `tenant_id`. `content` is
 * set when it can be added after the `id` field; otherwise the developer adds it.
 */
function userModelFor(root: string, { name }: Capability): { content?: string } | undefined {
	const model = source(root, USER_MODEL);

	if (name !== 'scim' || (model !== undefined && /\btenant_id\s*:/.test(withoutComments(model)))) {
		return;
	}

	const id = /^([ \t]*)id: field\.number\(\),(\r?\n)/m;

	return {
		content: id.test(model ?? '')
			? model?.replace(id, '$&$1tenant_id: field.number(),$2')
			: undefined,
	};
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

async function installCapability(
	root: string,
	entry: Capability,
	{ add, print }: InstallPorts,
): Promise<void> {
	const { name, dependency, flag, required } = entry;

	const { file, call, config } = switchOf(root, entry);

	assertSupported(root, entry);
	assertReadable(root);

	const state = readFlag(config, call, flag.property, flag.item);

	const edited = switchOn(config, call, flag.property, flag.item);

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

	const migration = migrationFor(root, entry);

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
	const byHand = state === 'absent' || state === 'code';

	if (!byHand) {
		print(changed ? `Installed ${name}.` : `${name}: nothing to change.`);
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
		listCapabilities(root, effects.print);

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
