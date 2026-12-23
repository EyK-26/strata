import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { CommandBootstrappedApp, defineApp } from '@getstrata/bootstrap/application';
import { CORE_CONFIG_TOKEN, REDIS_URL_CONFIG_KEY } from '@getstrata/bootstrap/config';
import { HEALTH_PROBES_TOKEN } from '@getstrata/bootstrap/health';
import { CORE_STORAGE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import { readRedisQueueSnapshot } from '@getstrata/core/queue/queueMetrics';
import type { EnvRecord } from '@getstrata/core/runtime/appEnv';

import packageJson from '../../package.json' with { type: 'json' };
import { withCommandCleanup } from '../commandCleanup.ts';
import { printRoutes } from '../openapi.ts';
import type { StrataAppConfig } from '../types.ts';

import { applicationMigrations } from './migrate.ts';

export type Diagnostic =
	| 'about'
	| 'config:show'
	| 'doctor'
	| 'route:list'
	| 'model:show'
	| 'event:list'
	| 'policy:list'
	| 'db:table'
	| 'db:show'
	| 'queue:monitor';

type Runtime = CommandBootstrappedApp;

function output(value: unknown) {
	console.log(JSON.stringify(value, null, 2));
}

// Runtime connections only. Never read application rows or include SQL defaults, expressions or grants.
async function describeDatabase(app: Runtime, table?: string) {
	return app.invoke({ kind: 'command' }, async ({ database }) => {
		const rows = await database.execute<{ name: string; rls: boolean; forced_rls: boolean }>({
			text: `SELECT c.relname AS name, c.relrowsecurity AS rls,
c.relforcerowsecurity AS forced_rls,
CASE WHEN $1::text IS NOT NULL THEN (
 SELECT json_agg(json_build_object('name',a.attname,'type',pg_catalog.format_type(a.atttypid,a.atttypmod),'nullable',NOT a.attnotnull) ORDER BY a.attnum)
 FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
) END AS columns,
CASE WHEN $1::text IS NOT NULL THEN ARRAY(
 SELECT i.indexname FROM pg_catalog.pg_indexes i WHERE i.schemaname='public' AND i.tablename=c.relname ORDER BY i.indexname
) END AS indexes,
CASE WHEN $1::text IS NOT NULL THEN ARRAY(
 SELECT con.conname FROM pg_catalog.pg_constraint con WHERE con.conrelid=c.oid ORDER BY con.conname
) END AS constraints
FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace
AND c.relkind IN ('r','p') AND ($1::text IS NULL OR c.relname=$1)
AND has_schema_privilege('public','USAGE') AND has_table_privilege(c.oid,'SELECT')
ORDER BY c.relname`,
			params: [table ?? null],
		});

		return rows;
	});
}

async function canReadModels(app: Runtime, tables: readonly string[]) {
	return app.invoke({ kind: 'command' }, async ({ database }) => {
		const [row] = await database.execute<{ readable: boolean }>({
			text: `SELECT has_schema_privilege('public','USAGE') AND NOT EXISTS (
SELECT 1 FROM unnest($1::text[]) t(name)
LEFT JOIN pg_catalog.pg_class c ON c.relname=t.name AND c.relnamespace='public'::regnamespace
WHERE c.oid IS NULL OR NOT has_table_privilege(c.oid,'SELECT')
) AS readable`,
			params: [tables],
		});

		return row?.readable === true;
	});
}

async function queue(app: Runtime, readSnapshot: typeof readRedisQueueSnapshot) {
	const failed = await app.queueServices.countForMetrics();

	if (!app.queueCapabilities.controller) {
		return { failed, transport: 'inline', unfinished: 0 };
	}

	const url = app.context.container.resolve(CORE_CONFIG_TOKEN).get<string>(REDIS_URL_CONFIG_KEY);

	const { queueKeys } = resolveQueueRuntimeConfig({ APP_KEY_PREFIX: app.config.appKeyPrefix });

	const snapshot = await readSnapshot(url ?? '', { queueKeys });

	return {
		...snapshot,
		failed,
		unfinished: snapshot.priorities.reduce((sum, p) => sum + p.unfinished, 0),
	};
}

async function doctor(
	app: Runtime,
	project: StrataAppConfig,
	env: EnvRecord,
	tables: readonly string[],
	readSnapshot: typeof readRedisQueueSnapshot,
) {
	const { container } = app.context;

	const health = await app.application.run((scope) => scope.resolve(HEALTH_PROBES_TOKEN));

	const services = await health.check();

	const schema = await health.schema();

	const migrations = await (
		await applicationMigrations(project)
	)
		.status(env)
		.catch(() => undefined);

	const outstanding = migrations?.filter((row) => row.status !== 'up').length ?? null;

	const permissions = await canReadModels(app, tables);

	const store = container.resolve(CORE_STORAGE_TOKEN);

	const storage = app.operations
		? 'workspace-scoped'
		: await store.exists('strata-doctor/read-probe', { signal: AbortSignal.timeout(2000) }).then(
				() => true,
				() => false,
			);

	const jobs = await queue(app, readSnapshot).catch(() => null);

	const ready =
		services.ready &&
		schema &&
		outstanding === 0 &&
		permissions &&
		storage !== false &&
		jobs !== null;

	if (!ready) {
		process.exitCode = 1;
	}

	return {
		ready,
		services: services.checks,
		schema,
		outstanding,
		readableModelTables: permissions,
		storageRead: storage,
		queue: jobs,
	};
}

export async function runDiagnostic(
	name: Diagnostic,
	project: StrataAppConfig,
	args: string[],
	env: EnvRecord,
	readSnapshot = readRedisQueueSnapshot,
) {
	let stage = 'application configuration and registrations';

	const {
		values: { max },
	} = parseArgs({
		args: name === 'queue:monitor' ? args : [],
		options: { max: { type: 'string' } },
	});

	if (max !== undefined && (!/^(0|[1-9]\d*)$/.test(max) || !Number.isSafeInteger(Number(max)))) {
		throw new Error('--max must be a non-negative integer.');
	}

	const [requested] = args;

	if ((name === 'db:table' || name === 'model:show') && !requested) {
		throw new Error(`${name} requires a name.`);
	}

	try {
		const entry: ReturnType<typeof defineApp> = await import(
			pathToFileURL(project.application ?? '').href
		);

		const environment = Object.freeze({ ...env });

		if (name === 'db:table' || name === 'db:show' || name === 'queue:monitor') {
			stage = 'runtime database and queue';
			const app = await entry.createApp({ mode: 'command', migrate: false, environment });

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

					output(
						requested
							? tables[0]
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

		if (name === 'route:list') {
			return printRoutes(inventory, args);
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

		if (name === 'model:show') {
			const model = models.find((item) => item.name === requested);

			if (!model) {
				stage = 'registered model';
				throw new Error();
			}

			return output(model);
		}

		const summary = {
			application: basename(project.root),
			strata: packageJson.version,
			bun: Bun.version,
			config,
			routes: inventory.length,
			models: models.length,
			policies: policies.length,
			events: events.length,
		};

		if (name === 'about') {
			return output(summary);
		}

		stage = 'database, permissions and services';
		const app = await entry.createApp({ mode: 'command', migrate: false, environment });

		const report = await withCommandCleanup(
			() =>
				doctor(
					app,
					project,
					environment,
					models.map((model) => model.table),
					readSnapshot,
				),
			() => app.context.dispose(),
		);

		output({
			...summary,
			productionSecrets: config.production ? 'validated' : 'skipped',
			mail: 'configuration only',
			...report,
		});
	} catch {
		// Driver messages can contain URLs, SQL or values. Do not retain them even as verbose causes.
		throw new Error(`${name} failed. Check ${stage}.`);
	}
}
