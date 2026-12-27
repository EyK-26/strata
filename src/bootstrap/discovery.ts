/**
 * What an application declares by putting it in a conventional place under its root. Each
 * kind is read from there unless the application registers it itself, and both are checked alike.
 */
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Policy, type PolicyClass, policyResourceName } from '#core/auth/policy';
import { isServiceDeclaration, type ServiceDeclaration } from '#core/contracts/services';
import type { ServiceResolver } from '#core/contracts/token';
import { serviceTokenName } from '#core/contracts/token';
import type { DatabaseDefinition } from '#core/database/bindings';
import { isModelClass } from '#core/database/model';
import type { DurableListener } from '#core/events/outbox/index';
import { canonicalLanguageTag } from '#core/language/language';
import { type Language, PLACEHOLDER } from '#core/language/translate';
import { Job, type JobFactory } from '#core/queue/index';

import { bootRefusal, redacted } from './bootRefusal';
import type { AppModule, NamedCommand } from './contracts';
import type { ListenerDeclarations } from './listeners';
import { assertModuleDeclarations } from './moduleComposition';
import { isRouteSet } from './router/define';
import type { ApplicationSchedule } from './schedule';

type Environment = Readonly<Record<string, string | undefined>>;

/** A job class; each attempt constructs it with the application's read-only services. */
type DiscoveredJobClass = (new (services: ServiceResolver) => Job) & { jobName: string };

type JobManifestEntry = DiscoveredJobClass | { name: string; create: JobFactory };

/** One entry of `listeners`: in-process declarations or a durable (outbox) listener. */
type Listener = ListenerDeclarations | DurableListener;

/** The default export of `src/schedule.ts`, and a module's `schedule`. */
type ScheduleDefinition = (
	schedule: ApplicationSchedule,
	services: import('./contracts').ModuleServices,
) => void | Promise<void>;

/** The lists an application gives instead of having them discovered. */
interface RegisteredDeclarations {
	readonly models?: NonNullable<DatabaseDefinition['models']>;
	readonly policies?: readonly PolicyClass[];
	readonly jobs?: readonly JobManifestEntry[];
	readonly listeners?: readonly Listener[];
	readonly observers?: readonly ListenerDeclarations[];
	readonly commands?: readonly NamedCommand[];
	readonly modules?: readonly AppModule[];
	readonly providers?: readonly ServiceDeclaration[];
	readonly schedule?: ScheduleDefinition;
	readonly languages?: readonly Language[];
}

/** A copy whose lists no later change to the definition can reach. */
function snapshotRegistered(register: RegisteredDeclarations): Readonly<RegisteredDeclarations> {
	return Object.freeze(
		Object.fromEntries(
			Object.entries(register).map(([kind, value]) => [
				kind,
				Array.isArray(value) ? Object.freeze([...value]) : value,
			]),
		),
	);
}

interface Declared {
	readonly models: NonNullable<DatabaseDefinition['models']>[number];
	readonly policies: PolicyClass;
	readonly jobs: JobManifestEntry;
	readonly listeners: Listener;
	readonly observers: ListenerDeclarations;
	readonly commands: unknown;
	readonly modules: AppModule;
	readonly providers: ServiceDeclaration;
	readonly schedule: ScheduleDefinition;
	readonly languages: Language;
}

type Kind = keyof Declared;

interface Source<T> {
	/** A directory read with everything below it, or one file. */
	readonly at: string;
	/** What one file declares; it throws the reason when the file is no such declaration. */
	read(exports: Record<string, unknown>, path: string): readonly unknown[];
	/** `value` as a declaration of this kind; it throws the reason when it is none. */
	entry(value: unknown): T;
	/** The name no two declarations may share. */
	name?(entry: T): string | undefined;
}

/** The default export, or what to write instead of it. */
function defaultExport(
	exports: Record<string, unknown>,
	accepts: (value: unknown) => boolean,
	write: string,
	directory: string,
): readonly unknown[] {
	const value = exports.default;

	if (accepts(value)) {
		return [value];
	}

	const what = value === undefined ? 'has no default export' : 'exports the wrong thing by default';

	throw new TypeError(`${what}; write "${write}", or move the file out of ${directory}.`);
}

function accepted<T>(value: unknown, is: (value: unknown) => value is T, reason: string): T {
	if (!is(value)) {
		throw new TypeError(reason);
	}

	return value;
}

function isFunction<T>(value: unknown): value is T {
	return typeof value === 'function';
}

function isPolicyClass(value: unknown): value is PolicyClass {
	return typeof value === 'function' && value.prototype instanceof Policy;
}

function isDurableListener(value: unknown): value is DurableListener {
	return (
		typeof value === 'object' &&
		value !== null &&
		'name' in value &&
		typeof value.name === 'string' &&
		'event' in value &&
		typeof value.event === 'string' &&
		'handle' in value &&
		typeof value.handle === 'function'
	);
}

function isListenerDeclarations(value: unknown): value is ListenerDeclarations {
	return (
		typeof value === 'object' &&
		value !== null &&
		'services' in value &&
		Array.isArray(value.services) &&
		'modelEffects' in value &&
		Array.isArray(value.modelEffects)
	);
}

function isListener(value: unknown): value is Listener {
	return isDurableListener(value) || isListenerDeclarations(value);
}

function isJob(value: unknown): value is JobManifestEntry {
	if (typeof value === 'function') {
		return (
			'jobName' in value &&
			typeof value.jobName === 'string' &&
			value.jobName.trim() !== '' &&
			(value.prototype instanceof Job || typeof value.prototype?.handle === 'function')
		);
	}

	return (
		typeof value === 'object' &&
		value !== null &&
		'name' in value &&
		typeof value.name === 'string' &&
		value.name.trim() !== '' &&
		'create' in value &&
		typeof value.create === 'function'
	);
}

function isObject<T>(value: unknown): value is T {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One entry of `src/providers` or of a module's `providers`. */
function applicationService(value: unknown): ServiceDeclaration {
	const declaration = accepted(
		value,
		isServiceDeclaration,
		'application providers are made by service, resourceService, valueService or aliasService.',
	);

	if ('lifetime' in declaration && declaration.lifetime === 'execution') {
		throw new TypeError(
			`application service "${serviceTokenName(declaration.token)}" must have application lifetime.`,
		);
	}

	return declaration;
}

/** Module exports are external data: each field is read as `unknown` before it is checked. */
function moduleEntry(value: unknown): AppModule {
	const module = accepted<AppModule>(
		value,
		isObject,
		'exports no module; write "export default { name: \'...\' } satisfies AppModule".',
	);

	const field = (name: string): unknown => Reflect.get(module, name);

	const name = field('name');

	if (typeof name !== 'string' || !name.trim()) {
		throw new TypeError('the module needs a name.');
	}

	const order = field('order');

	if (order !== undefined && (typeof order !== 'number' || !Number.isFinite(order))) {
		throw new TypeError('"order" must be a number.');
	}

	for (const routes of ['routes', 'webRoutes']) {
		if (field(routes) !== undefined && !isRouteSet(field(routes))) {
			throw new TypeError(`"${routes}" must be what defineRoutes returns.`);
		}
	}

	if (field('schedule') !== undefined && typeof field('schedule') !== 'function') {
		throw new TypeError('"schedule" must be a function.');
	}

	const providers = field('providers');

	if (providers !== undefined) {
		if (!Array.isArray(providers)) {
			throw new TypeError('"providers" must be a list of services.');
		}

		providers.forEach(applicationService);
	}

	assertModuleDeclarations(module, name);

	return module;
}

function placeholdersOf(text: string): ReadonlySet<string> {
	return new Set(text.match(PLACEHOLDER));
}

/** A language with a frozen copy of its messages, each checked against its English key. */
function languageEntry(value: unknown): Language {
	const language = accepted<Language>(
		value,
		isObject,
		'a language is { tag, messages }, as src/lang/<tag>.ts exports its messages.',
	);

	const tag: unknown = Reflect.get(language, 'tag');

	if (typeof tag !== 'string' || canonicalLanguageTag(tag) !== tag) {
		throw new TypeError('name the file by its language tag, such as de.ts or pt-BR.ts.');
	}

	const messages: unknown = Reflect.get(language, 'messages');

	const prototype = isObject<object>(messages) ? Object.getPrototypeOf(messages) : undefined;

	if (!isObject<object>(messages) || (prototype !== Object.prototype && prototype !== null)) {
		throw new TypeError('the messages are an object of strings, keyed by the English text.');
	}

	const checked = Object.entries(messages).map(([english, message]) => {
		if (typeof message !== 'string') {
			throw new TypeError(`the message for ${JSON.stringify(english)} is not a string.`);
		}

		const known = placeholdersOf(english);

		// A text without placeholders may hold any colon.
		const unknown =
			known.size > 0 ? [...placeholdersOf(message)].find((name) => !known.has(name)) : undefined;

		if (unknown !== undefined) {
			throw new TypeError(
				`the message for ${JSON.stringify(english)} has "${unknown}", which the English text lacks.`,
			);
		}

		return [english, message] as const;
	});

	return Object.freeze({ tag, messages: Object.freeze(Object.fromEntries(checked)) });
}

const KINDS: { readonly [K in Kind]: Source<Declared[K]> } = {
	models: {
		at: 'src/models',
		read: (exports) => Object.values(exports).filter(isModelClass),
		entry: (value) =>
			accepted<Declared['models']>(
				value,
				(model): model is Declared['models'] => isObject(model) || typeof model === 'function',
				'lists no model.',
			),
	},
	policies: {
		at: 'src/policies',
		read: (exports, path) =>
			defaultExport(
				exports,
				isPolicyClass,
				`export default class ${basename(path).replace(/\.[^.]+$/, '')} extends Policy`,
				'src/policies',
			),
		entry: (value) => {
			const policy = accepted(value, isPolicyClass, 'lists no class that extends Policy.');

			if (policy.length > 0) {
				throw new TypeError(
					`${policy.name} takes constructor arguments, but a policy is constructed without any.`,
				);
			}

			return policy;
		},
		name: policyResourceName,
	},
	jobs: {
		at: 'src/jobs',
		read: (exports) => {
			const jobs = Object.entries(exports)
				.filter(
					([name, value]) =>
						name === 'default' || (typeof value === 'function' && 'jobName' in value),
				)
				.map(([, value]) => value);

			if (jobs.length === 0) {
				throw new TypeError('exports no job; move a helper out of src/jobs.');
			}

			return jobs;
		},
		entry: (value) =>
			accepted(value, isJob, 'a job is a class with a static jobName and a handle() method.'),
		name: (job) => (typeof job === 'function' ? job.jobName : job.name),
	},
	listeners: {
		at: 'src/listeners',
		read: (exports) =>
			defaultExport(
				exports,
				isListener,
				'export default defineEventListener(...)',
				'src/listeners',
			),
		entry: (value) => {
			const listener = accepted(
				value,
				isListener,
				'use defineModelListener, defineEventListener or defineDurableListener.',
			);

			return isDurableListener(listener)
				? listener
				: Object.freeze({
						services: Object.freeze([...listener.services]),
						modelEffects: Object.freeze([...listener.modelEffects]),
					});
		},
		name: (listener) => (isDurableListener(listener) ? listener.name : undefined),
	},
	observers: {
		at: 'src/observers',
		read: (exports) =>
			defaultExport(
				exports,
				isListenerDeclarations,
				'export default defineObserver(Model, { ... })',
				'src/observers',
			),
		entry: (value) =>
			accepted(value, isListenerDeclarations, 'use defineObserver(Model, { ... }).'),
	},
	commands: {
		at: 'src/commands',
		read: (exports) => [exports.default],
		entry: (value) => value,
	},
	modules: {
		at: 'src/modules',
		read: (exports) => [exports.default],
		entry: moduleEntry,
		name: (module) => module.name,
	},
	providers: {
		at: 'src/providers',
		read: (exports) => {
			const declared = Array.isArray(exports.default) ? exports.default : [exports.default];

			return declared.every(isServiceDeclaration)
				? declared
				: defaultExport(exports, () => false, 'export default service(...)', 'src/providers');
		},
		entry: applicationService,
	},
	schedule: {
		at: 'src/schedule.ts',
		read: (exports) =>
			defaultExport(exports, isFunction, 'export default (schedule) => { ... }', 'src'),
		entry: (value) =>
			accepted<ScheduleDefinition>(value, isFunction, '"schedule" must be a function.'),
	},
	languages: {
		at: 'src/lang',
		read: (exports, path) => {
			if (dirname(path) !== 'src/lang') {
				throw new TypeError('is in a folder; the language files are those directly in src/lang.');
			}

			const [messages] = defaultExport(
				exports,
				isObject,
				'export default { ... } satisfies Messages',
				'src/lang',
			);

			return [{ tag: basename(path).replace(/\.[^.]+$/, ''), messages }];
		},
		entry: languageEntry,
		name: (language) => language.tag,
	},
};

/** The word a duplicate is reported with. */
const LABELS: Partial<Record<Kind, string>> = {
	policies: 'policy',
	jobs: 'job',
	listeners: 'durable listener',
	modules: 'module',
	languages: 'language',
};

const CODE = /\.(ts|tsx|js|jsx|mts|mjs)$/;

const NOT_DECLARATIONS = /\.(d|test|spec)\.[cm]?[jt]sx?$/;

function isMissing(error: unknown): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

const linked = (path: string) =>
	bootRefusal(`${path}: symbolic links are not discovered; move the file into place.`);

/** The entries of a directory in lexical order; none when it is absent. Dot entries are skipped. */
async function entriesOf(root: string, directory: string): Promise<Dirent[]> {
	let entries: Dirent[];

	try {
		entries = await readdir(join(root, directory), { withFileTypes: true });
	} catch (error) {
		if (isMissing(error)) {
			return [];
		}

		throw bootRefusal(`${directory} cannot be read; it must be a directory.`, { cause: error });
	}

	entries = entries.filter((entry) => !entry.name.startsWith('.'));

	for (const entry of entries) {
		// A link may lead anywhere, and what it names would be imported.
		if (entry.isSymbolicLink()) {
			throw linked(`${directory}/${entry.name}`);
		}
	}

	return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const isCode = (entry: Dirent) =>
	entry.isFile() && CODE.test(entry.name) && !NOT_DECLARATIONS.test(entry.name);

async function filesBelow(root: string, directory: string): Promise<string[]> {
	const files: string[] = [];

	for (const entry of await entriesOf(root, directory)) {
		const path = `${directory}/${entry.name}`;

		if (entry.isDirectory()) {
			files.push(...(await filesBelow(root, path)));
		} else if (isCode(entry)) {
			files.push(path);
		}
	}

	return files;
}

/** `src/modules/<name>/index.*`, one per folder. */
async function moduleFiles(root: string): Promise<string[]> {
	const files: string[] = [];

	for (const folder of await entriesOf(root, 'src/modules')) {
		const path = `src/modules/${folder.name}`;

		if (!folder.isDirectory()) {
			if (isCode(folder)) {
				throw bootRefusal(
					`${path} is not in a module folder; move it to src/modules/<name>/index.ts or out of src/modules.`,
				);
			}

			continue;
		}

		const indexes = (await entriesOf(root, path)).filter(
			(entry) => isCode(entry) && /^index\.[a-z]+$/.test(entry.name),
		);

		const [index] = indexes;

		if (index === undefined) {
			throw bootRefusal(
				`${path} has no index.ts. Export the module from one, or remove the directory.`,
			);
		}

		if (indexes.length > 1) {
			throw bootRefusal(`${path} has ${indexes.length} index files; keep one.`);
		}

		files.push(`${path}/${index.name}`);
	}

	return files;
}

/** The one file of a kind, when the application has it. */
async function singleFile(root: string, path: string): Promise<string[]> {
	try {
		if ((await lstat(join(root, path))).isSymbolicLink()) {
			throw linked(path);
		}
	} catch (error) {
		if (isMissing(error)) {
			return [];
		}

		throw error;
	}

	return [path];
}

async function filesOf(kind: Kind, root: string): Promise<string[]> {
	const { at } = KINDS[kind];

	if (kind === 'modules') {
		return moduleFiles(root);
	}

	if (!CODE.test(at)) {
		return filesBelow(root, at);
	}

	return singleFile(root, at);
}

/** The position Bun reports and its own reason, as an author needs them. */
function failureAt(thrown: unknown): string {
	// A file with several syntax errors reports them together; the first is the one to fix.
	const error: unknown = thrown instanceof AggregateError ? thrown.errors[0] : thrown;

	const position: unknown = error instanceof Error ? Reflect.get(error, 'position') : undefined;

	const at =
		typeof position === 'object' && position !== null && 'line' in position && 'column' in position
			? `:${String(position.line)}:${String(position.column)}`
			: '';

	return `${at}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Import `<root>/<path>`. A failure is a boot refusal naming the file and the reason, without
 * the secrets of `environment`.
 */
async function importApplicationFile(
	root: string,
	path: string,
	environment: Environment,
): Promise<Record<string, unknown>> {
	try {
		return await import(pathToFileURL(join(root, path)).href);
	} catch (error) {
		const reason = `Cannot load ${path}${failureAt(error)}`
			.replaceAll(`${root}${sep}`, '')
			.replaceAll(`${process.cwd()}${sep}`, '');

		throw redacted(bootRefusal(reason, { cause: error }), environment);
	}
}

/** One declaration and where it was found, as messages name it. */
interface Found<T> {
	readonly value: T;
	readonly location: string;
}

function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Each declaration once, checked, with no two under one name. */
function checkedEntries<K extends Kind>(
	kind: K,
	found: readonly Found<unknown>[],
	taken: ReadonlyMap<string, string> = new Map(),
): readonly Found<Declared[K]>[] {
	const source: Source<Declared[K]> = KINDS[kind];

	const seen = new Set<unknown>();

	const names = new Map(taken);

	const entries: Found<Declared[K]>[] = [];

	for (const { value, location } of found) {
		if (seen.has(value)) {
			continue;
		}

		seen.add(value);
		let entry: Declared[K];

		try {
			entry = source.entry(value);
		} catch (error) {
			throw bootRefusal(`${location}: ${reasonOf(error)}`, { cause: error });
		}

		const name = source.name?.(entry);

		if (name !== undefined) {
			const previous = names.get(name);

			if (previous !== undefined) {
				throw bootRefusal(`Duplicate ${LABELS[kind]} "${name}" in ${previous} and ${location}.`);
			}

			names.set(name, location);
		}

		entries.push(Object.freeze({ value: entry, location }));
	}

	return Object.freeze(entries);
}

interface DiscoverOptions {
	/** A list here replaces reading the kind from the root, even when it is empty. */
	readonly register?: Readonly<RegisteredDeclarations>;
	/** Its secrets are left out of every message. */
	readonly environment?: Environment;
	readonly warn?: (message: string) => void;
	/** Declared elsewhere (by modules), and checked together with these. */
	readonly more?: readonly Found<unknown>[];
	/** Names already taken, with who holds each. */
	readonly taken?: ReadonlyMap<string, string>;
}

async function readFiles(
	kind: Kind,
	root: string,
	{ environment = {}, warn }: DiscoverOptions,
): Promise<Found<unknown>[]> {
	const found: Found<unknown>[] = [];

	for (const path of await filesOf(kind, root)) {
		const exports = await importApplicationFile(root, path, environment);

		let declared: readonly unknown[];

		try {
			declared = KINDS[kind].read(exports, path);
		} catch (error) {
			throw bootRefusal(`${path} ${reasonOf(error)}`, { cause: error });
		}

		if (declared.length === 0 && kind === 'models') {
			warn?.(`${path} declares no model class, so it registers nothing.`);
		}

		found.push(...declared.map((value) => ({ value, location: path })));
	}

	return found;
}

/** The declarations of one kind, registered or read from `root`, in a stable order. */
async function discover<K extends Kind>(
	kind: K,
	root: string,
	options: DiscoverOptions = {},
): Promise<readonly Found<Declared[K]>[]> {
	const registered: unknown = options.register?.[kind];

	try {
		let found: Found<unknown>[];

		if (registered === undefined) {
			found = await readFiles(kind, root, options);
		} else {
			const list: readonly unknown[] = Array.isArray(registered) ? registered : [registered];

			found = list.map((value, index) => ({ value, location: `register.${kind}[${index}]` }));
		}

		return checkedEntries(kind, [...found, ...(options.more ?? [])], options.taken);
	} catch (error) {
		throw redacted(error, options.environment ?? {});
	}
}

/** In-process declarations and durable listeners apart, each in the order given. */
function partitionListeners(listeners: readonly Listener[]) {
	const inProcess: ListenerDeclarations[] = [];

	const durable: DurableListener[] = [];

	for (const listener of listeners) {
		if (isDurableListener(listener)) {
			durable.push(listener);
		} else {
			inProcess.push(listener);
		}
	}

	return { inProcess: Object.freeze(inProcess), durable: Object.freeze(durable) };
}

/** Directories that look meant for a kind and are not read. */
async function misplacedDirectories(root: string): Promise<readonly string[]> {
	const read = Object.values(KINDS)
		.map(({ at }) => at)
		.filter((at) => !CODE.test(at));

	const messages: string[] = [];

	for (const entry of await entriesOf(root, 'src')) {
		const path = `src/${entry.name}`;

		const meant = read.find((at) => {
			const singular = at.replace(/ies$/, 'y').replace(/s$/, '');

			return at !== path && [at, singular].includes(path.toLowerCase());
		});

		if (entry.isDirectory() && meant !== undefined) {
			messages.push(`${path} is not read; move its files to ${meant}.`);
		}
	}

	return messages;
}

export type {
	DiscoverOptions,
	Found,
	JobManifestEntry,
	Listener,
	RegisteredDeclarations,
	ScheduleDefinition,
};
export {
	discover,
	importApplicationFile,
	isListener,
	isPolicyClass,
	misplacedDirectories,
	partitionListeners,
	snapshotRegistered,
};
