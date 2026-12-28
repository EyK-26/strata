import { basename } from 'node:path';

import type { CommandBootstrappedApp } from '#bootstrap/application';
import { APPLICATION_SETTINGS } from '#bootstrap/config';
import { resolveQueueRuntimeConfig } from '#core/queue/queueConfig';
import { readRedisQueueSnapshot } from '#core/queue/queueMetrics';

import packageJson from '../../package.json' with { type: 'json' };
import { describeTables } from '../databaseInspection.ts';
import { loadApplication } from '../loadApplication.ts';
import { stopApplication } from '../longCommand.ts';
import { printRoutes, showRoute } from '../openapi.ts';
import { bootCommand } from '../projectCommands.ts';
import { printListing, textTable } from '../textTable.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';
import { withApplication } from '../withApplication.ts';

import { advisory, bootFailure, failed, renderChecks, runDoctorChecks } from './doctor.ts';

export type Runtime = CommandBootstrappedApp;

type Environment = CommandInput['environment'];

function output(value: unknown) {
	console.log(JSON.stringify(value, null, 2));
}

/** `enabled` without `FORCE` still lets the table's owner read every row. */
const rowSecurity = ({ rls, forced_rls }: { rls: boolean; forced_rls: boolean }) =>
	rls ? (forced_rls ? 'forced' : 'enabled, not forced') : 'off';

/** What `db:show` and `db:table` print: only tables the runtime role can read. */
async function describeDatabase(app: Runtime, table?: string) {
	const tables = await describeTables(app, table === undefined ? undefined : [table]);

	return tables
		.filter(({ readable }) => readable)
		.map(({ name, rls, forced_rls, columns, indexes, constraints }) => ({
			name,
			rls,
			forced_rls,
			columns: columns?.map(({ name, type, nullable }) => ({ name, type, nullable })) ?? null,
			indexes,
			constraints,
		}));
}

function describeTable(table: Awaited<ReturnType<typeof describeDatabase>>[number]): string {
	const columns = textTable(
		['column', 'type', 'nullable'],
		(table.columns ?? []).map(({ name, type, nullable }) => [name, type, nullable ? 'yes' : 'no']),
	);

	const names = (title: string, list: readonly string[] | null) =>
		textTable(
			[title],
			(list ?? []).map((name) => [name]),
		);

	return [
		textTable(['table', table.name], [['row-level security', rowSecurity(table)]]),
		columns,
		names('index', table.indexes),
		names('constraint', table.constraints),
	].join('\n\n');
}

function redisSnapshot(app: Runtime, readSnapshot: typeof readRedisQueueSnapshot) {
	const { redisUrl } = app.context.container.resolve(APPLICATION_SETTINGS);

	const { queueKeys } = resolveQueueRuntimeConfig({ APP_KEY_PREFIX: app.config.appKeyPrefix });

	return readSnapshot(redisUrl, { queueKeys });
}

async function queue(app: Runtime, readSnapshot: typeof readRedisQueueSnapshot) {
	const failed = await app.queueServices.countForMetrics();

	if (app.queueCapabilities.driver !== 'redis') {
		return { failed, transport: 'inline', unfinished: 0 };
	}

	const snapshot = await redisSnapshot(app, readSnapshot);

	return {
		...snapshot,
		failed,
		unfinished: snapshot.priorities.reduce((sum, p) => sum + p.unfinished, 0),
	};
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown error');

function doctorSummary<T extends object>(project: StrataAppConfig, inventory: T) {
	return {
		application: basename(project.root),
		strata: packageJson.version,
		bun: Bun.version,
		...inventory,
	};
}

/** Print doctor's findings and set the exit code. */
function printReport(
	json: boolean,
	summary: ReturnType<typeof doctorSummary> & { config?: { production?: boolean } },
	report: Awaited<ReturnType<typeof runDoctorChecks>>,
): void {
	const ready = report.checks.every(({ status }) => status !== 'failed');

	if (!ready) {
		process.exitCode = 1;
	}

	if (json) {
		output({
			...summary,
			productionSecrets: summary.config?.production ? 'validated' : 'skipped',
			mail: 'configuration only',
			ready,
			...report,
		});

		return;
	}

	console.log(
		`${ready ? 'Ready' : 'Not ready'}: ${summary.application} (Strata ${summary.strata}, Bun ${summary.bun})\n${renderChecks(report.checks)}`,
	);
}

/**
 * Loads what the command reads, then reads it. A failure to load says what is wrong; a later one
 * may carry driver text, so its message names only the stage and --verbose prints the cause.
 */
async function inspect<T>(
	name: string,
	load: () => Promise<T>,
	read: (loaded: T, stage: (next: string) => void) => unknown,
	stage = 'application configuration and registrations',
): Promise<void> {
	const loaded = await load();

	let current = stage;

	try {
		await read(loaded, (next) => {
			current = next;
		});
	} catch (error) {
		throw new Error(
			`${name} failed. Check ${current}.`,
			error instanceof Error && error.message ? { cause: error } : undefined,
		);
	}
}

/** A command that reads the booted application, and disposes it. */
function inspectBooted(
	name: string,
	project: StrataAppConfig,
	{ environment }: CommandInput,
	read: (app: Runtime, stage: (next: string) => void) => Promise<void>,
): Promise<void> {
	return inspect(
		name,
		() => bootCommand(project, environment),
		(app, stage) =>
			withApplication(
				() => app,
				() => read(app, stage),
			),
		'runtime database and queue',
	);
}

async function inspectRoutes(project: StrataAppConfig, environment: Environment) {
	return (await loadApplication(project)).inspectRoutes(environment);
}

type Inspected = Awaited<ReturnType<typeof inspectRoutes>>;

/** What the definition registers, which an application without it cannot report. */
function described({ details }: Inspected) {
	if (!details) {
		throw new Error();
	}

	return details;
}

/** A command that reads the compiled routes and registrations without starting the application. */
function inspectDefinition(
	name: string,
	read: (inspected: Inspected, input: CommandInput, stage: (next: string) => void) => unknown,
) {
	return (project: StrataAppConfig, input: CommandInput): Promise<void> =>
		inspect(
			name,
			() => inspectRoutes(project, input.environment),
			(inspected, stage) => read(inspected, input, stage),
		);
}

const routeList = inspectDefinition('route:list', ({ inventory }, { options }) =>
	printRoutes(inventory, {
		path: options.path === undefined ? undefined : String(options.path),
		name: options.name === undefined ? undefined : String(options.name),
		json: options.json === true,
	}),
);

const routeShow = inspectDefinition('route:show', ({ inventory }, { args }, stage) => {
	stage('route name or path; route:list shows both');

	showRoute(inventory, args.route ?? '');
});

const policyList = inspectDefinition('policy:list', (inspected, { options }) =>
	printListing(described(inspected).policies, {
		json: options.json === true,
		headers: ['resource'],
		cells: (resource) => [resource],
		empty: 'No policies registered.',
	}),
);

const eventList = inspectDefinition('event:list', (inspected, { options }) =>
	printListing(described(inspected).events, {
		json: options.json === true,
		headers: ['listener'],
		cells: (listener) => [listener],
		empty: 'No listeners registered.',
	}),
);

const configShow = inspectDefinition('config:show', (inspected) =>
	output(described(inspected).config),
);

function summarize(project: StrataAppConfig, inspected: Inspected) {
	const { config, models, policies, events } = described(inspected);

	return {
		models,
		summary: doctorSummary(project, {
			config,
			routes: inspected.inventory.length,
			models: models.length,
			policies: policies.length,
			events: events.length,
		}),
	};
}

const about = (project: StrataAppConfig, input: CommandInput) =>
	inspectDefinition('about', (inspected) => output(summarize(project, inspected).summary))(
		project,
		input,
	);

async function dbShow(project: StrataAppConfig, input: CommandInput): Promise<void> {
	await inspectBooted('db:show', project, input, async (app) => {
		const tables = await describeDatabase(app);

		if (!input.options.json) {
			console.log(
				textTable(
					['table', 'row-level security'],
					tables.map((table) => [table.name, rowSecurity(table)]),
				),
			);

			return;
		}

		output({
			database: 'PostgreSQL',
			schema: 'public',
			tables: tables.map(({ name, rls, forced_rls }) => ({ name, rls, forced_rls })),
		});
	});
}

async function dbTable(project: StrataAppConfig, input: CommandInput): Promise<void> {
	await inspectBooted('db:table', project, input, async (app, stage) => {
		const [table] = await describeDatabase(app, input.args.table);

		if (!table) {
			stage('readable public table');
			throw new Error();
		}

		if (input.options.json) {
			output(table);
		} else {
			console.log(describeTable(table));
		}
	});
}

async function queueMonitor(
	project: StrataAppConfig,
	input: CommandInput,
	readSnapshot = readRedisQueueSnapshot,
): Promise<void> {
	const max = input.options.max === undefined ? undefined : String(input.options.max);

	if (max !== undefined && (!/^(0|[1-9]\d*)$/.test(max) || !Number.isSafeInteger(Number(max)))) {
		throw new Error('--max must be a non-negative integer.');
	}

	await inspectBooted('queue:monitor', project, input, async (app) => {
		const jobs = await queue(app, readSnapshot);

		output(jobs);

		if (max !== undefined && jobs.unfinished > Number(max)) {
			process.exitCode = 1;
		}
	});
}

/** The checks of the booted application. Whatever stops them is still part of the report. */
async function checkRunning(
	project: StrataAppConfig,
	environment: Environment,
	tables: string[],
	readSnapshot: typeof readRedisQueueSnapshot,
): Promise<Awaited<ReturnType<typeof runDoctorChecks>>> {
	let app: Runtime;

	try {
		app = await bootCommand(project, environment);
	} catch (error) {
		return { checks: [bootFailure(error, environment)], queue: { failed: null } };
	}

	let report: Awaited<ReturnType<typeof runDoctorChecks>>;

	try {
		report = await runDoctorChecks(
			app,
			project,
			environment,
			tables,
			app.queueCapabilities.driver === 'redis' ? () => redisSnapshot(app, readSnapshot) : undefined,
		);
	} catch (error) {
		report = {
			checks: [
				failed(
					'doctor',
					`The checks did not complete (${errorName(error)}).`,
					'Run the command again with --verbose.',
				),
			],
			queue: { failed: null },
		};
	}

	try {
		await stopApplication(app.application);
	} catch (error) {
		report.checks.push(
			advisory(
				failed(
					'shutdown',
					`The application did not shut down cleanly (${errorName(error)}).`,
					'Start the server and stop it to read its shutdown error.',
				),
			),
		);
	}

	return report;
}

async function doctor(
	project: StrataAppConfig,
	{ options, environment }: CommandInput,
	readSnapshot = readRedisQueueSnapshot,
): Promise<void> {
	const json = options.json === true;

	try {
		const { models, summary } = summarize(project, await inspectRoutes(project, environment));

		const tables = models.map((model) => model.table);

		printReport(json, summary, await checkRunning(project, environment, tables, readSnapshot));
	} catch (error) {
		// Whatever stops doctor before its checks is still its report.
		printReport(json, doctorSummary(project, {}), {
			checks: [bootFailure(error, environment)],
			queue: { failed: null },
		});
	}
}

export {
	about,
	configShow,
	dbShow,
	dbTable,
	doctor,
	eventList,
	policyList,
	queueMonitor,
	routeList,
	routeShow,
};
