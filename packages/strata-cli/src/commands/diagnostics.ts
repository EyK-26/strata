import { basename } from 'node:path';
import { parseArgs } from 'node:util';

import type { CommandBootstrappedApp } from '@getstrata/bootstrap/application';
import { APPLICATION_SETTINGS } from '@getstrata/bootstrap/config';
import { resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import { readRedisQueueSnapshot } from '@getstrata/core/queue/queueMetrics';
import type { EnvRecord } from '@getstrata/core/runtime/appEnv';

import packageJson from '../../package.json' with { type: 'json' };
import { withCommandCleanup } from '../commandCleanup.ts';
import { describeTables } from '../databaseInspection.ts';
import { loadApplication } from '../loadApplication.ts';
import { printRoutes, showRoute } from '../openapi.ts';
import { isBootRefusal } from '../presentError.ts';
import { textTable } from '../textTable.ts';
import type { StrataAppConfig } from '../types.ts';

import { advisory, bootFailure, failed, renderChecks, runDoctorChecks } from './doctor.ts';

export type Diagnostic =
	| 'about'
	| 'config:show'
	| 'doctor'
	| 'route:list'
	| 'route:show'
	| 'event:list'
	| 'policy:list'
	| 'db:table'
	| 'db:show'
	| 'queue:monitor';

export type Runtime = CommandBootstrappedApp;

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

	if (!app.queueCapabilities.controller) {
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
	args: string[],
	summary: ReturnType<typeof doctorSummary> & { config?: { production?: boolean } },
	report: Awaited<ReturnType<typeof runDoctorChecks>>,
): void {
	const ready = report.checks.every(({ status }) => status !== 'failed');

	if (!ready) {
		process.exitCode = 1;
	}

	if (args.includes('--json')) {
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

export async function runDiagnostic(
	name: Diagnostic,
	project: StrataAppConfig,
	args: string[],
	env: EnvRecord,
	readSnapshot = readRedisQueueSnapshot,
) {
	let stage = 'application configuration and registrations';

	// A boot failure says what is wrong; a later one may carry driver text.
	let booting = true;

	const {
		values: { max },
	} = parseArgs({
		args: name === 'queue:monitor' ? args : [],
		options: { max: { type: 'string' } },
	});

	if (max !== undefined && (!/^(0|[1-9]\d*)$/.test(max) || !Number.isSafeInteger(Number(max)))) {
		throw new Error('--max must be a non-negative integer.');
	}

	const requested = args.find((arg) => !arg.startsWith('-'));

	if ((name === 'db:table' || name === 'route:show') && !requested) {
		throw new Error(`${name} requires a name.`);
	}

	try {
		const entry = await loadApplication(project);

		const environment = Object.freeze({ ...env });

		if (name === 'db:table' || name === 'db:show' || name === 'queue:monitor') {
			stage = 'runtime database and queue';
			const app = await entry.boot({ mode: 'command', environment });

			booting = false;
			await withCommandCleanup(
				async () => {
					if (name === 'queue:monitor') {
						const jobs = await queue(app, readSnapshot);

						output(jobs);

						if (max !== undefined && jobs.unfinished > Number(max)) {
							process.exitCode = 1;
						}

						return;
					}

					const tables = await describeDatabase(app, requested);

					if (requested && !tables.length) {
						stage = 'readable public table';
						throw new Error();
					}

					const [described] = tables;

					if (!args.includes('--json')) {
						console.log(
							requested && described
								? describeTable(described)
								: textTable(
										['table', 'row-level security'],
										tables.map((table) => [table.name, rowSecurity(table)]),
									),
						);

						return;
					}

					output(
						requested
							? described
							: {
									database: 'PostgreSQL',
									schema: 'public',
									tables: tables.map(({ name, rls, forced_rls }) => ({ name, rls, forced_rls })),
								},
					);
				},
				() => app.context.dispose(),
			);

			return;
		}

		const { inventory, details } = await entry.inspectRoutes(environment);

		booting = false;

		if (name === 'route:list') {
			return printRoutes(inventory, args);
		}

		if (name === 'route:show') {
			stage = 'route name; route:list shows the names';

			return showRoute(inventory, args);
		}

		if (!details) {
			throw new Error();
		}

		const { policies, models, events, config } = details;

		if (name === 'policy:list') {
			return output(policies);
		}

		if (name === 'event:list') {
			return output(events);
		}

		if (name === 'config:show') {
			return output(config);
		}

		const summary = doctorSummary(project, {
			config,
			routes: inventory.length,
			models: models.length,
			policies: policies.length,
			events: events.length,
		});

		if (name === 'about') {
			return output(summary);
		}

		stage = 'database, permissions and services';
		const tables = models.map((model) => model.table);

		let report: Awaited<ReturnType<typeof runDoctorChecks>>;

		let app: Runtime;

		try {
			app = await entry.boot({ mode: 'command', environment });
		} catch (error) {
			return printReport(args, summary, {
				checks: [bootFailure(error, environment)],
				queue: { failed: null },
			});
		}

		const booted = app;

		try {
			report = await runDoctorChecks(
				app,
				project,
				environment,
				tables,
				app.queueCapabilities.controller ? () => redisSnapshot(booted, readSnapshot) : undefined,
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
			await app.context.dispose();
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

		printReport(args, summary, report);
	} catch (error) {
		// Whatever stops doctor before its checks is still its report.
		if (name === 'doctor') {
			return printReport(args, doctorSummary(project, {}), {
				checks: [bootFailure(error, env)],
				queue: { failed: null },
			});
		}

		if (booting || isBootRefusal(error)) {
			throw error;
		}

		// The message stays generic; the cause is printed only with --verbose.
		throw new Error(
			`${name} failed. Check ${stage}.`,
			error instanceof Error && error.message ? { cause: error } : undefined,
		);
	}
}
