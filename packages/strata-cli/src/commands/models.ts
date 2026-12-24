/** `model:show`, `model:check`, `model:sync` and the drift line after a development migration. */
import { realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { CommandBootstrappedApp, defineApp } from '@getstrata/bootstrap/application';
import { isModelClass, Model, modelTable } from '@getstrata/core/database/model';
import { effectiveAppEnv, type EnvRecord, isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { withCommandCleanup } from '../commandCleanup.ts';
import {
	describeTables,
	type TableDescription,
	tableDescriptionQuery,
} from '../databaseInspection.ts';
import { findModelSources, type ModelSource } from '../modelFiles.ts';
import { rewriteFields } from '../modelRewrite.ts';
import {
	compareModels,
	type Drift,
	driftLines,
	findDrift,
	modelName,
	modelShape,
	type RegisteredModel,
	selectModels,
	syncable,
} from '../modelSchema.ts';
import { diagnoseFailure } from '../presentError.ts';
import { escapeTerminal } from '../scaffold/literals.ts';
import { formatScaffoldContent } from '../scaffold/scaffoldFile.ts';
import { addedChecklist, removedReferences } from '../syncChecklist.ts';
import { textTable } from '../textTable.ts';
import type { StrataAppConfig } from '../types.ts';

/** Boot the application in command mode, without migrating, and dispose it afterwards. */
async function withModelApp(
	project: StrataAppConfig,
	environment: EnvRecord,
	work: (app: CommandBootstrappedApp) => Promise<void>,
): Promise<void> {
	const entry: ReturnType<typeof defineApp> = await import(
		pathToFileURL(project.application ?? '').href
	);

	const app = await entry.createApp({
		mode: 'command',
		migrate: false,
		environment: Object.freeze({ ...environment }),
	});

	await withCommandCleanup(
		() => work(app),
		() => app.context.dispose(),
	);
}

/** The source of each registered class model, by its registered name. */
async function sourcesByName(
	project: StrataAppConfig,
	models: readonly RegisteredModel[],
): Promise<Map<string, ModelSource>> {
	const sources = await findModelSources(project.root);

	return new Map(
		models.flatMap((model) => {
			const source = sources.find((candidate) => candidate.model === model);

			return source ? [[modelName(model), source] as const] : [];
		}),
	);
}

async function checkModels(
	project: StrataAppConfig,
	app: CommandBootstrappedApp,
	name: string | undefined,
	json: boolean,
): Promise<void> {
	const { models, drift } = await findDrift(app, name);

	const sources = await sourcesByName(project, app.models);

	const file = (model: string) => {
		const source = sources.get(model);

		return source && relative(project.root, source.file);
	};

	if (drift.length) {
		process.exitCode = 1;
	}

	if (json) {
		const findings = drift.map(({ expected: _, ...item }) => ({
			...item,
			file: file(item.model),
		}));

		console.log(JSON.stringify({ ok: !drift.length, models: models.length, findings }, null, 2));

		return;
	}

	if (!drift.length) {
		console.log(`${models.length} model(s) match their tables.`);

		return;
	}

	for (const item of drift) {
		const path = file(item.model);

		console.log(`${item.model}${path ? ` (${path})` : ''}: ${item.message}`);
	}

	for (const model of new Set(drift.filter(syncable).map((item) => item.model))) {
		console.log(`Run bun strata model:sync ${model} to update its fields.`);
	}
}

/** A line diff of the `fields` object, by longest common subsequence. */
function diffLines(before: string, after: string): string[] {
	const [a, b] = [before.split('\n'), after.split('\n')];

	const length = a.map(() => new Array<number>(b.length).fill(0));

	const common = (i: number, j: number) => length[i]?.[j] ?? 0;

	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			const row = length[i];

			if (row) {
				row[j] =
					a[i] === b[j] ? common(i + 1, j + 1) + 1 : Math.max(common(i + 1, j), common(i, j + 1));
			}
		}
	}

	const lines: string[] = [];

	for (let i = 0, j = 0; i < a.length || j < b.length;) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			lines.push(`  ${a[i]}`);
			i++;
			j++;
		} else if (i < a.length && (j >= b.length || common(i + 1, j) >= common(i, j + 1))) {
			lines.push(`- ${a[i++]}`);
		} else {
			lines.push(`+ ${b[j++]}`);
		}
	}

	return lines;
}

/** The declarations that stop the application booting when they name a column with no field. */
function columnReferences(model: ModelSource['model'], column: string): string[] {
	const names = (key: string): unknown => Reflect.get(model, key);

	return ['$fillable', '$guarded', '$casts'].filter((key) => {
		const declared = names(key);

		return Array.isArray(declared)
			? declared.includes(column)
			: typeof declared === 'object' && declared !== null && Object.hasOwn(declared, column);
	});
}

/** Why one model's fields cannot be rewritten, or its new source. */
async function planSync(source: ModelSource | undefined, drift: readonly Drift[]) {
	if (!source) {
		return { refusal: 'it is not a class model declared with defineModel({ table, fields })' };
	}

	const { name: table, primaryKey } = modelTable(source.model);

	const referenced = drift.flatMap(({ problem, field }) => {
		const used = problem === 'missing-column' && field ? columnReferences(source.model, field) : [];

		return used.length ? [`${field} from ${used.join(' and ')}`] : [];
	});

	if (referenced.length) {
		return { refusal: `remove ${referenced.join(', ')} first` };
	}

	try {
		return {
			source,
			file: source.file,
			rewrite: rewriteFields(await Bun.file(source.file).text(), table, primaryKey, drift),
		};
	} catch (error) {
		return { refusal: error instanceof Error ? error.message : String(error) };
	}
}

/** Replace a source file in one step, so an interrupted write never leaves half a model. */
async function replaceFile(file: string, content: string): Promise<void> {
	// The file a link points to, so the link itself stays.
	const target = await realpath(file);

	const temporary = `${target}.${crypto.randomUUID()}.tmp`;

	try {
		await writeFile(temporary, content, { flag: 'wx', mode: (await stat(target)).mode });
		await rename(temporary, target);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function syncModels(
	project: StrataAppConfig,
	app: CommandBootstrappedApp,
	name: string | undefined,
	dryRun: boolean,
): Promise<void> {
	const { drift } = await findDrift(app, name);

	const sources = await sourcesByName(project, app.models);

	if (!drift.length) {
		console.log('Nothing to sync: the models match their tables.');

		return;
	}

	for (const [model, items] of Map.groupBy(drift, (item) => item.model)) {
		const changes = items.filter(syncable);

		const source = sources.get(model);

		const plan = changes.length
			? await planSync(source, changes)
			: { refusal: items.map((item) => item.message).join(', ') };

		if (!('rewrite' in plan) || !plan.rewrite) {
			process.exitCode = 1;
			console.log(`${model}: not rewritten, ${plan.refusal}. Change it by hand:`);

			for (const item of items) {
				console.log(`  ${item.message}`);
			}

			continue;
		}

		const path = relative(project.root, plan.file);

		const named = (problem: Drift['problem']) =>
			changes.filter((item) => item.problem === problem).flatMap((item) => item.field ?? []);

		const added = named('missing-field');

		const removed = named('missing-column');

		const [table] = added.length ? await describeTables(app, [items[0]?.table ?? '']) : [];

		// Gathered before the rewrite, so a preview and the real run print the same.
		const checklist = [
			...addedChecklist(
				plan.source,
				(table?.columns ?? []).filter((column) => added.includes(column.name)),
				project.root,
				app.operations !== undefined,
			),
			...(await removedReferences(plan.source, removed, project.root)),
		];

		// What the file will hold, so a preview shows what a real run writes.
		const written = formatScaffoldContent(plan.file, plan.rewrite.source, project.root);

		if (dryRun) {
			console.log(`${model} (${path}):`);
			console.log(diffLines(await Bun.file(plan.file).text(), written).join('\n'));
		} else {
			await replaceFile(plan.file, written);
			console.log(`${model}: updated the fields in ${path}.`);

			for (const { field, text } of plan.rewrite.comments) {
				console.log(`  Left in place above the removed field ${field}: ${text}`);
			}

			if (added.length) {
				console.log(`  Added ${added.join(', ')}. static $fillable is unchanged.`);
			}

			if (removed.length) {
				console.log(`  Removed ${removed.join(', ')}.`);
			}
		}

		for (const line of checklist) {
			console.log(line);
		}
	}
}

/** Methods whose whole body returns a relation: calling one only describes a query. */
const RELATION_METHOD =
	/\breturn\s+this\.(?:hasMany|hasOne|belongsTo|belongsToMany|hasManyThrough|morphMany|morphOne|morphTo)\s*\(/;

function relationMethods(model: object): string[] {
	const names = new Set<string>();

	for (
		let prototype: object | null = Reflect.get(model, 'prototype');
		prototype && prototype !== Model.prototype;
		prototype = Object.getPrototypeOf(prototype)
	) {
		for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(prototype))) {
			if (
				name !== 'constructor' &&
				typeof value === 'function' &&
				RELATION_METHOD.test(String(value))
			) {
				names.add(name);
			}
		}
	}

	return [...names];
}

function describeRelation(name: string, query: object) {
	const { type: _, name: __, ...keys } = { ...Reflect.get(query, 'relation') };

	const related: unknown = Reflect.get(query, 'related');

	const target =
		typeof related === 'function' || (typeof related === 'object' && related !== null)
			? {
					model: String(Reflect.get(related, 'name')),
					table: String(Reflect.get(Reflect.get(related, 'binding')?.table ?? {}, 'name')),
				}
			: {};

	return { name, kind: String(Reflect.get(query, 'kind')), ...target, ...keys };
}

async function showModel(app: CommandBootstrappedApp, name: string, json: boolean): Promise<void> {
	// Fails for a name that is not registered.
	selectModels(app.models, name);

	for (const model of app.models.filter((candidate) => modelName(candidate) === name)) {
		const shown = await inspectModel(app, model);

		console.log(json ? JSON.stringify(shown, null, 2) : describeModel(shown));
	}
}

async function inspectModel(app: CommandBootstrappedApp, model: RegisteredModel) {
	const shape = modelShape(model);

	const table = isModelClass(model) ? modelTable(model) : model.table;

	const declared = (key: string): unknown =>
		isModelClass(model) ? Reflect.get(model, `$${key}`) : Reflect.get(model.attributes, key);

	const relations = await app.invoke({ kind: 'command' }, ({ database }) => {
		if (!isModelClass(model)) {
			return [];
		}

		const record = database.model(model).newRecord({});

		return relationMethods(model).map((method) =>
			describeRelation(method, Reflect.apply(Reflect.get(record, method), record, [])),
		);
	});

	const softDeletes: unknown = table.softDeletes
		? (Reflect.get(Object(table.softDeletes), 'column') ?? 'deleted_at')
		: false;

	const tenant = shape.fields.some((field) => field.name === 'tenant_id') ? 'tenant_id' : null;

	return {
		name: shape.name,
		table: shape.table,
		primaryKey: shape.primaryKey,
		fields: shape.fields,
		fillable: declared('fillable') ?? [],
		guarded: declared('guarded'),
		hidden: declared('hidden') ?? [],
		relations,
		tenancy: { application: app.operations ? 'rls' : 'none', column: tenant },
		softDeletes,
		timestamps: declared('timestamps') ?? true,
	};
}

function listed(value: unknown): string {
	if (Array.isArray(value)) {
		return value.join(', ') || '-';
	}

	return value === undefined ? '-' : String(value);
}

function describeModel(shown: Awaited<ReturnType<typeof inspectModel>>): string {
	const { tenancy, softDeletes } = shown;

	const summary = textTable(
		['model', shown.name],
		[
			['table', shown.table],
			['primary key', shown.primaryKey],
			['tenancy', `${tenancy.application}${tenancy.column ? ` (${tenancy.column})` : ''}`],
			['soft deletes', softDeletes === false ? 'no' : String(softDeletes)],
			['timestamps', shown.timestamps ? 'yes' : 'no'],
			['fillable', listed(shown.fillable)],
			['guarded', listed(shown.guarded)],
			['hidden', listed(shown.hidden)],
		],
	);

	const fields = textTable(
		['field', 'type', 'nullable', 'cast'],
		shown.fields.map(({ name, type, nullable, cast }) => [
			name,
			type ?? '-',
			nullable === undefined ? '-' : nullable ? 'yes' : 'no',
			cast ?? '-',
		]),
	);

	const relations = textTable(
		['relation', 'kind', 'model', 'table', 'keys'],
		shown.relations.map((relation) => {
			const { name, kind, model, table, ...keys }: Record<string, unknown> = relation;

			return [
				String(name),
				String(kind),
				listed(model),
				listed(table),
				Object.entries(keys)
					.map(([key, value]) => `${key}=${String(value)}`)
					.join(' '),
			];
		}),
	);

	return [summary, fields, ...(shown.relations.length ? [relations] : [])].join('\n\n');
}

type ModelCommand = 'model:show' | 'model:check' | 'model:sync';

function runModelCommand(
	command: ModelCommand,
	project: StrataAppConfig,
	args: string[],
	environment: EnvRecord,
): Promise<void> {
	const name = args.find((arg) => !arg.startsWith('-'));

	if (command === 'model:show' && !name) {
		throw new Error('model:show requires a name.');
	}

	return withModelApp(project, environment, (app) => {
		if (command === 'model:show') {
			return showModel(app, name ?? '', args.includes('--json'));
		}

		return command === 'model:check'
			? checkModels(project, app, name, args.includes('--json'))
			: syncModels(project, app, name, args.includes('--dry-run'));
	});
}

/** `migrations.readModels` of the application entry; undefined on an entry without one. */
async function modelReader(
	project: StrataAppConfig,
): Promise<ReturnType<typeof defineApp>['migrations']['readModels'] | undefined> {
	const entry: Partial<ReturnType<typeof defineApp>> = await import(
		pathToFileURL(project.application ?? '').href
	);

	return entry.migrations?.readModels;
}

/** Why the comparison did not run, in the words of the failure and never its class name. */
function driftFailure(error: unknown, environment: EnvRecord): string {
	// The report reads as the runtime role, not as the login that just migrated.
	const diagnosis = diagnoseFailure(error, {
		command: 'migrate',
		env: environment,
		login: 'runtime',
	});

	if (diagnosis) {
		return escapeTerminal(`${diagnosis.reason} ${diagnosis.fix}`);
	}

	// A wrapper names what failed and its cause says why.
	const said: string[] = [];

	for (let node = error; node !== undefined && said.length < 3;) {
		const message = node instanceof Error ? node.message : String(node);

		said.push(...message.split('\n', 1).filter(Boolean));
		node = node instanceof Error ? node.cause : undefined;
	}

	return escapeTerminal(said.join(': ') || 'the failure had no message');
}

/**
 * After migrating a development database, name each model the new schema left behind. It only
 * reports: it boots nothing, and a comparison that cannot run never fails the migration.
 */
async function reportModelDrift(project: StrataAppConfig, environment: EnvRecord): Promise<void> {
	const name = effectiveAppEnv(environment).toLowerCase();

	if (isProductionEnv(environment) || !['local', 'development', 'dev'].includes(name)) {
		return;
	}

	// An imported module may set it; the migration's result is not the report's to change.
	const { exitCode } = process;

	try {
		const read = await modelReader(project);

		await read?.(Object.freeze({ ...environment }), async ({ models, execute }) => {
			const { drift } = await compareModels(models, (tables) =>
				execute<TableDescription>(tableDescriptionQuery(tables)),
			);

			for (const line of driftLines(drift)) {
				console.log(line);
			}
		});
	} catch (error) {
		console.warn(
			`Models were not compared with the database: ${driftFailure(error, environment)}\nRun bun strata model:check.`,
		);
	} finally {
		process.exitCode = exitCode ?? 0;
	}
}

export type { ModelCommand };
export { reportModelDrift, runModelCommand };
