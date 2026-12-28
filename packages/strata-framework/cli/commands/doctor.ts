import { RedisClient } from 'bun';

import { APPLICATION_SETTINGS } from '#bootstrap/config';
import { HEALTH_PROBES_TOKEN } from '#bootstrap/health';
import { STORAGE_TOKEN } from '#core/contracts/serviceTokens';
import { withoutSecrets } from '#core/runtime/appEnv';
import type { EnvRecord } from '#core/runtime/appEnv';

import { commandDefinition } from '../commandDefinitions.ts';
import { driftLines, findDrift, syncable } from '../modelSchema.ts';
import {
	diagnoseFailure,
	type FailureContext,
	grantGuide,
	isBootRefusal,
} from '../presentError.ts';
import { validateProjectCommand } from '../projectCommands.ts';
import { loadAppCommands } from '../resolveApp.ts';
import type { StrataAppConfig } from '../types.ts';

import type { Runtime } from './diagnostics.ts';
import { applicationMigrations } from './migrate.ts';

/**
 * `failed` leaves the application not ready: a condition `/ready` fails for (`readiness`), or a
 * database grant the application cannot serve without. Everything else is at most a `warning`.
 */
interface DoctorCheck {
	readonly name: string;
	readonly status: 'ok' | 'warning' | 'failed';
	readonly readiness: boolean;
	readonly reason?: string;
	readonly fix?: string;
}

/** The checks `/ready` covers; a boot that fails serves nothing at all. */
const READINESS = new Set(['boot', 'capabilities', 'database', 'redis', 'schema']);

const check = (
	name: string,
	status: DoctorCheck['status'],
	reason?: string,
	fix?: string,
): DoctorCheck => ({
	name,
	status,
	readiness: READINESS.has(name),
	...(reason === undefined ? {} : { reason, fix }),
});

const ok = (name: string) => check(name, 'ok');

const failed = (name: string, reason: string, fix: string) => check(name, 'failed', reason, fix);

const warning = (name: string, reason: string, fix: string) => check(name, 'warning', reason, fix);

/** PostgreSQL refusing a privilege, wherever it sits among the causes. */
function isRefusedPrivilege(error: unknown): boolean {
	return (
		diagnoseFailure(error, { command: 'doctor', env: {} })?.reason.endsWith(
			'lacks a required privilege.',
		) === true
	);
}

/** A failed check from a thrown value, never repeating text that could hold a secret. */
function thrown(
	name: string,
	error: unknown,
	context: FailureContext,
	reason: string,
	fix: string,
): DoctorCheck {
	// A boot refusal already says what is wrong, without driver text or values.
	if (isBootRefusal(error)) {
		return failed(name, error.message, 'Make the change it names, then run `bun strata doctor`.');
	}

	const diagnosis = diagnoseFailure(error, context);

	return diagnosis
		? failed(name, diagnosis.reason, diagnosis.fix)
		: failed(name, `${reason} (${error instanceof Error ? error.name : 'unknown error'})`, fix);
}

/** The same finding where it does not make the application unready. */
const advisory = (result: DoctorCheck): DoctorCheck => ({ ...result, status: 'warning' });

/** A boot that fails leaves nothing else to check. */
function bootFailure(error: unknown, env: EnvRecord): DoctorCheck {
	if (isBootRefusal(error)) {
		return failed('boot', error.message, 'Make the change it names, then run `bun strata doctor`.');
	}

	const context = { command: 'doctor', env };

	const diagnosis = diagnoseFailure(error, context);

	if (diagnosis) {
		return failed('boot', diagnosis.reason, diagnosis.fix);
	}

	const reason = withoutSecrets(error instanceof Error ? error.message : String(error), env);

	return failed(
		'boot',
		reason,
		/^(Production startup blocked|Missing required settings)/.test(reason)
			? 'Set what it names, then run `bun strata secrets:check`.'
			: 'Make the change it names, then run `bun strata doctor`.',
	);
}

async function databaseCheck(app: Runtime, env: EnvRecord): Promise<DoctorCheck> {
	const fix = 'Check the database URL and that PostgreSQL is running.';

	try {
		await app.invoke({ kind: 'command' }, ({ database }) =>
			database.execute({ text: 'SELECT 1', params: [] }),
		);
	} catch (error) {
		return thrown('database', error, { command: 'doctor', env }, 'The database probe failed', fix);
	}

	return failed('database', 'The database probe timed out.', fix);
}

async function redisCheck(app: Runtime, env: EnvRecord): Promise<DoctorCheck> {
	const fix = 'Check REDIS_URL and that Redis is running.';

	const { redisUrl: url } = app.context.container.resolve(APPLICATION_SETTINGS);

	let client: RedisClient | undefined;

	try {
		client = new RedisClient(url, { autoReconnect: false, connectionTimeout: 1000 });
		await client.ping();
	} catch (error) {
		return thrown('redis', error, { command: 'doctor', env }, 'The Redis probe failed', fix);
	} finally {
		client?.close();
	}

	return failed('redis', 'The Redis probe timed out.', fix);
}

async function migrationsCheck(project: StrataAppConfig, env: EnvRecord): Promise<DoctorCheck> {
	let outstanding: number;

	try {
		const rows = await (await applicationMigrations(project)).status(env);

		outstanding = rows.filter((row) => row.status !== 'up').length;
	} catch (error) {
		return advisory(
			thrown(
				'migrations',
				error,
				{ command: 'migrate:status', env },
				'The migration history could not be read',
				'Run `bun strata migrate:status` with the migration login.',
			),
		);
	}

	// Pending files also fail the schema check; a record without its file does not.
	return outstanding === 0
		? ok('migrations')
		: warning(
				'migrations',
				`${outstanding} migration(s) are pending or missing.`,
				'Run `bun strata migrate:status`, then `bun strata migrate`.',
			);
}

async function modelsCheck(app: Runtime, env: EnvRecord, tables: readonly string[]) {
	try {
		const [row] = await app.invoke({ kind: 'command' }, ({ database }) =>
			database.execute<{
				role: string;
				schema: boolean;
				unreadable: { table: string; absent: boolean }[] | null;
			}>({
				text: `SELECT current_user AS role, has_schema_privilege('public','USAGE') AS schema,
(SELECT json_agg(json_build_object('table',t.name,'absent',c.oid IS NULL))
FROM unnest($1::text[]) t(name)
LEFT JOIN pg_catalog.pg_class c ON c.relname=t.name AND c.relnamespace='public'::regnamespace
WHERE c.oid IS NULL OR NOT has_table_privilege(c.oid,'SELECT')) AS unreadable`,
				params: [tables],
			}),
		);

		const missing = [
			...(row?.schema === false ? [`login "${row.role}" lacks USAGE on schema public`] : []),
			...(row?.unreadable ?? [])
				.filter(({ absent }) => !absent)
				.map(({ table }) => `login "${row?.role}" lacks SELECT on public.${table}`),
		];

		const absent = (row?.unreadable ?? [])
			.filter(({ absent }) => absent)
			.map(({ table }) => `table public.${table} does not exist`);

		const reason = `${[...missing, ...absent].join('; ')}.`;

		const fix = `Apply the migrations, or add the grant in src/db/runtimeGrants.ts as described in ${grantGuide('runtime')}.`;

		if (missing.length) {
			return failed('models', reason, fix);
		}

		return absent.length ? warning('models', reason, fix) : ok('models');
	} catch (error) {
		const result = thrown(
			'models',
			error,
			{ command: 'doctor', env, login: 'runtime' },
			'Model tables could not be checked',
			'Check the database.',
		);

		// Only a refused grant is known to stop the application.
		return isRefusedPrivilege(error) ? result : advisory(result);
	}
}

/** Fields that disagree with their columns. Missing and unreadable tables are `models` findings. */
async function modelDriftCheck(app: Runtime): Promise<DoctorCheck> {
	try {
		const drift = (await findDrift(app)).drift.filter(syncable);

		return drift.length
			? warning(
					'model-drift',
					`${driftLines(drift).join(' | ')}.`,
					'Run `bun strata model:check`, then `bun strata model:sync`.',
				)
			: ok('model-drift');
	} catch {
		return warning(
			'model-drift',
			'Models could not be compared with their tables.',
			'Run `bun strata model:check --verbose`.',
		);
	}
}

/**
 * The failed-job table is optional to serving requests, so a missing grant on it is a warning, as
 * it leaves `/ready` successful.
 */
async function failedJobsCheck(app: Runtime, env: EnvRecord) {
	const invoke = app.operations ?? app.invoke;

	const login = app.operations ? 'operations' : 'runtime';

	let count: number | null = null;

	let result = ok('failed-jobs');

	try {
		const [row] = await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'cli.doctor' } },
			({ database }) =>
				database.execute<{ role: string; missing: string[] | null; sequence: boolean | null }>({
					text: `SELECT current_user AS role,
(SELECT json_agg(p) FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p
WHERE NOT has_table_privilege(to_regclass('public.failed_job'), p)) AS missing,
NOT has_sequence_privilege(to_regclass('public.failed_job_id_seq'), 'USAGE') AS sequence`,
					params: [],
				}),
		);

		const missing = [
			...(row?.missing ? [`${row.missing.join(', ')} on public.failed_job`] : []),
			...(row?.sequence ? ['USAGE on public.failed_job_id_seq'] : []),
		];

		if (missing.length) {
			result = warning(
				'failed-jobs',
				`Login "${row?.role}" lacks ${missing.join(' and ')}, so failed jobs cannot be fully recorded, replayed or pruned.`,
				`Grant them as described in ${grantGuide(login)}.`,
			);
		}

		count = await app.queueServices.countForMetrics();
	} catch (error) {
		// A refused read is the missing grant reported above.
		if (result.status === 'ok') {
			result = advisory(
				thrown(
					'failed-jobs',
					error,
					{ command: 'doctor', env, login },
					'Recorded failures could not be counted',
					'Apply the migrations and check the database.',
				),
			);
		}
	}

	return { result, count };
}

/**
 * The schedule, events and pruning run beside requests, so a missing grant for them is a warning.
 * Tables the application does not have are left to the schema check.
 */
async function tableRightsCheck(app: Runtime, env: EnvRecord): Promise<DoctorCheck> {
	const invoke = app.operations ?? app.invoke;

	const login = app.operations ? 'operations' : 'runtime';

	// The failed-jobs check asks for `failed_job`, with its sequence.
	const needed = app
		.maintenanceRights()
		.filter(({ table }) => table !== 'failed_job')
		.flatMap(({ table, privileges }) => privileges.map((privilege) => ({ table, privilege })));

	try {
		const missing = await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'cli.doctor' } },
			({ database }) =>
				database.execute<{ role: string; table: string; privileges: string }>({
					text: `SELECT current_user AS role, need.name AS "table",
string_agg(need.privilege, ', ' ORDER BY need.position) AS privileges
FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS need(name, privilege, position)
WHERE NOT has_table_privilege(to_regclass('public.' || need.name), need.privilege)
GROUP BY need.name ORDER BY min(need.position)`,
					params: [needed.map(({ table }) => table), needed.map(({ privilege }) => privilege)],
				}),
		);

		const [first] = missing;

		return first
			? warning(
					'table-rights',
					`Login "${first.role}" lacks ${missing.map(({ table, privileges }) => `${privileges} on public.${table}`).join('; ')}, so scheduled tasks, events or pruning fail.`,
					`Grant them as described in ${grantGuide(login)}.`,
				)
			: ok('table-rights');
	} catch (error) {
		return advisory(
			thrown(
				'table-rights',
				error,
				{ command: 'doctor', env, login },
				'Table rights could not be read',
				'Check the database.',
			),
		);
	}
}

/** The CLI loads these only when one is named, so nothing else here has read them. */
async function commandsCheck(project: StrataAppConfig, env: EnvRecord): Promise<DoctorCheck> {
	try {
		const commands = await loadAppCommands(
			project,
			(name) => commandDefinition(name) !== undefined,
		);

		for (const [name, command] of Object.entries(commands)) {
			validateProjectCommand(name, command);
		}
	} catch (error) {
		return failed(
			'commands',
			withoutSecrets(error instanceof Error ? error.message : String(error), env),
			'Fix what it names, then run `bun strata doctor`.',
		);
	}

	return ok('commands');
}

async function storageCheck(app: Runtime): Promise<DoctorCheck> {
	// Workspace-scoped files have no probe outside a workspace.
	if (app.operations) {
		return ok('storage');
	}

	try {
		await app.context.container
			.resolve(STORAGE_TOKEN)
			.exists('strata-doctor/read-probe', { signal: AbortSignal.timeout(2000) });
	} catch (error) {
		return warning(
			'storage',
			`The storage driver refused a read probe (${error instanceof Error ? error.name : 'unknown error'}).`,
			'Check the storage driver settings and credentials.',
		);
	}

	return ok('storage');
}

async function runDoctorChecks(
	app: Runtime,
	project: StrataAppConfig,
	env: EnvRecord,
	tables: readonly string[],
	snapshot: (() => Promise<{ priorities: readonly { unfinished: number }[] }>) | undefined,
) {
	const health = await app.application.run((scope) => scope.resolve(HEALTH_PROBES_TOKEN));

	const services = await health.check();

	const checks: DoctorCheck[] = [
		services.checks.database === 'ok' ? ok('database') : await databaseCheck(app, env),
	];

	// An HTTP boot would refuse with this. The message names variables only, never their values.
	if (app.unmetCapabilities) {
		checks.push(
			failed(
				'capabilities',
				app.unmetCapabilities
					.replaceAll(':\n  - ', ': ')
					.replaceAll('\n  - ', '; ')
					.replaceAll('\n', '. '),
				'Make each change it names, then run `bun strata secrets:check`.',
			),
		);
	}

	if (services.checks.redis !== 'skipped') {
		checks.push(services.checks.redis === 'ok' ? ok('redis') : await redisCheck(app, env));
	}

	const schema = await health.schemaReport();

	const fix =
		'Apply the migrations and check the workspace isolation and health hook of defineApplication.';

	if (schema.ok) {
		checks.push(ok('schema'));
	} else if (schema.reason === undefined) {
		checks.push(
			thrown(
				'schema',
				schema.error,
				{ command: 'doctor', env },
				'The schema readiness check failed',
				fix,
			),
		);
	} else {
		checks.push(failed('schema', schema.reason, fix));
	}

	checks.push(
		await migrationsCheck(project, env),
		await modelsCheck(app, env, tables),
		await modelDriftCheck(app),
		await tableRightsCheck(app, env),
		await storageCheck(app),
		await commandsCheck(project, env),
	);

	let queue: object | null = null;

	if (snapshot) {
		try {
			const jobs = await snapshot();

			queue = {
				...jobs,
				unfinished: jobs.priorities.reduce((sum, p) => sum + p.unfinished, 0),
			};
			checks.push(ok('queue'));
		} catch (error) {
			checks.push(
				advisory(
					thrown(
						'queue',
						error,
						{ command: 'doctor', env },
						'The Redis queue could not be read',
						'Check REDIS_URL.',
					),
				),
			);
		}
	}

	const failures = await failedJobsCheck(app, env);

	checks.push(failures.result);

	return { checks, queue: { ...queue, failed: failures.count } };
}

const ORDER = { failed: 0, warning: 1, ok: 2 } as const;

/** Problems first, each with its reason and one line saying how to fix it. */
function renderChecks(checks: readonly DoctorCheck[]): string {
	return [...checks]
		.sort((a, b) => ORDER[a.status] - ORDER[b.status])
		.map(({ name, status, reason, fix }) =>
			reason
				? `${status.padEnd(8)}${name}: ${reason}\n${' '.repeat(8)}fix: ${fix}`
				: `${status.padEnd(8)}${name}`,
		)
		.join('\n');
}

export { advisory, bootFailure, failed, renderChecks, runDoctorChecks };
