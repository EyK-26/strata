import {
	classifyPostgresFailure,
	connectionLimitAdvice,
	isPostgresError,
} from '#core/database/errors';
import { redisServerError } from '#core/queue/redisCodes';
import { type EnvRecord, withoutSecrets } from '#core/runtime/appEnv';

import { escapeTerminal } from './scaffold/literals.ts';

/** How every command words a failure an operator can act on. */

const VERBOSE_HINT = 'Run the command again with --verbose to print the underlying error.';

const PROVISIONING =
	'https://github.com/EyK-26/strata/blob/main/docs/database-roles.md (PostgreSQL provisioning guide';

type Login = 'runtime' | 'operations';

/** Where the grants of a login are documented; a generated application has only this address. */
function grantGuide(login: Login): string {
	return `${PROVISIONING}, ${login} login)`;
}

/** Commands that reach the database through the operations login when one is configured. */
const OPERATIONS_COMMAND =
	/^(prune$|workspace:|outbox:|auth:|encryption:|queue:(monitor|failed|retry|flush-failed|recover-quarantined)$)/;

/** A refusal of the boot that already says what to fix, without driver text. */
function isBootRefusal(error: unknown): error is Error {
	return error instanceof Error && property(error, 'code') === 'STRATA_BOOT_REFUSAL';
}

interface FailureDiagnosis {
	readonly reason: string;
	readonly fix: string;
}

interface FailureContext {
	readonly command: string;
	readonly env: EnvRecord;
	/** The login the failing work used, where the command name does not tell. */
	readonly login?: Login;
}

function property(value: unknown, key: string): unknown {
	try {
		return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
	} catch {
		return undefined;
	}
}

/** The thrown value, its causes and aggregated errors, nearest first. */
function failureNodes(error: unknown): unknown[] {
	const nodes: unknown[] = [error];

	for (let index = 0; index < nodes.length && nodes.length < 32; index++) {
		const node = nodes[index];

		const errors = property(node, 'errors');

		for (const next of [property(node, 'cause'), ...(Array.isArray(errors) ? errors : [])]) {
			if (next !== undefined && !nodes.includes(next)) {
				nodes.push(next);
			}
		}
	}

	return nodes;
}

/** The login a setting names, without its URL or password. */
function login(env: EnvRecord, setting: string): string | undefined {
	try {
		const role = decodeURIComponent(new URL(env[setting]?.trim() ?? '').username);

		return role ? `${JSON.stringify(role)} (${setting})` : undefined;
	} catch {
		return undefined;
	}
}

/** The settings whose login the failing work may have used. */
function loginSettings({ command, env, login: known }: FailureContext): string[] {
	const runtime = env.APP_DATABASE_URL?.trim() ? 'APP_DATABASE_URL' : 'DATABASE_URL';

	const operations = env.OPERATIONS_DATABASE_URL?.trim() ? 'OPERATIONS_DATABASE_URL' : runtime;

	if (known) {
		return [known === 'operations' ? operations : runtime];
	}

	if (/^migrate(:|$)/.test(command)) {
		return [env.MIGRATION_DATABASE_URL?.trim() ? 'MIGRATION_DATABASE_URL' : runtime];
	}

	return OPERATIONS_COMMAND.test(command) ? [operations] : [...new Set([runtime, operations])];
}

function databaseLogin(context: FailureContext): { name: string; guide: string } {
	const settings = loginSettings(context);

	const logins = settings.flatMap((setting) => login(context.env, setting) ?? []);

	return {
		name: logins.length ? `login ${logins.join(' or ')}` : 'configured database login',
		guide: grantGuide(settings[0] === 'OPERATIONS_DATABASE_URL' ? 'operations' : 'runtime'),
	};
}

function diagnosePostgres(node: unknown, context: FailureContext): FailureDiagnosis | undefined {
	if (!isPostgresError(node)) {
		return undefined;
	}

	const failure = classifyPostgresFailure(node);

	const sqlState = failure?.sqlState;

	const detail = `${node.message ?? ''} (SQLSTATE ${sqlState})`;

	// 42501 also reports a row refused by row-level security, which no grant changes.
	if (sqlState === '42501' && /^(permission denied|must be owner)/.test(node.message ?? '')) {
		const { name, guide } = databaseLogin(context);

		return {
			reason: `PostgreSQL ${detail}: the ${name} lacks a required privilege.`,
			fix: `Grant it as described in ${guide}.`,
		};
	}

	// A migration that names a missing table or column is wrong itself: applying it again cannot help.
	if ((sqlState === '42P01' || sqlState === '42703') && !/^migrate(:|$)/.test(context.command)) {
		return {
			reason: `The database schema is behind the application: ${detail}.`,
			fix: 'Apply the migrations with `bun strata migrate`.',
		};
	}

	// PostgreSQL names the parent but not the columns the key references.
	const parent = /unique constraint matching given keys for referenced table "([^"]+)"/.exec(
		node.message ?? '',
	)?.[1];

	if (sqlState === '42830' && parent) {
		return {
			reason: `PostgreSQL ${detail}.`,
			fix: `${parent} needs a unique constraint on the referenced columns: add it in a migration that runs before this one.`,
		};
	}

	if (failure?.kind === 'authentication') {
		const { name } = databaseLogin(context);

		return {
			reason: `PostgreSQL rejected the ${name} (SQLSTATE ${sqlState}).`,
			fix: 'Check the password in the database URL and that the role may log in.',
		};
	}

	if (failure?.kind === 'pool-timeout') {
		return {
			reason: 'No PostgreSQL connection was available in time.',
			fix: 'If all of them stayed in use, shorten the work that holds one or raise DB_POOL_MAX; otherwise check that the server of the database URL answers.',
		};
	}

	const advice = connectionLimitAdvice(node);

	if (advice) {
		return advice;
	}

	if (failure?.kind === 'connection') {
		return {
			reason: 'Cannot connect to PostgreSQL.',
			fix: 'Check the host, port and TLS mode of the database URL and that the server is running.',
		};
	}

	return undefined;
}

function diagnoseRedis(node: unknown): FailureDiagnosis | undefined {
	const code = property(node, 'code');

	if (typeof code !== 'string') {
		return undefined;
	}

	if (/^ERR_REDIS_(AUTHENTICATION_FAILED|INVALID_PASSWORD|INVALID_USERNAME)$/.test(code)) {
		return {
			reason: 'Redis rejected the credentials.',
			fix: 'Check the user and password in REDIS_URL.',
		};
	}

	if (
		/^ERR_(REDIS_(CONNECTION_CLOSED|CONNECTION_TIMEOUT|IDLE_TIMEOUT)|QUEUE_REDIS_DEADLINE)$/.test(
			code,
		)
	) {
		return {
			reason: 'Cannot connect to Redis.',
			fix: 'Check the host, port and TLS mode of REDIS_URL and that the server is running.',
		};
	}

	const reply = property(node, 'message');

	// The second form is what a script's own command meets.
	if (
		code === redisServerError &&
		typeof reply === 'string' &&
		/^(NOPERM|ERR ACL failure in script:) /.test(reply)
	) {
		return {
			reason: 'Redis refuses a command or a key to the user of REDIS_URL.',
			fix: 'Grant the rights that the deployment guide lists.',
		};
	}

	return undefined;
}

/**
 * The workspace schema check's own sentence, which names each relation and the rule it breaks. A
 * migration runner or the database may raise it, wrapped in a failure that says neither.
 */
function diagnoseWorkspaceSchema(node: unknown): FailureDiagnosis | undefined {
	const message = property(node, 'message');

	const found =
		typeof message === 'string' &&
		/workspace schema validation failed|fails workspace isolation validation/.test(message);

	return found
		? {
				// It names relations as the catalog spells them.
				reason: escapeTerminal(message),
				fix: 'Force RLS, declare a deliberately shared relation, or pair the workspace columns of the foreign key.',
			}
		: undefined;
}

/** A recognised operator problem behind `error`; undefined for any other failure. */
function diagnoseFailure(error: unknown, context: FailureContext): FailureDiagnosis | undefined {
	for (const node of failureNodes(error)) {
		const diagnosis =
			diagnoseWorkspaceSchema(node) ?? diagnosePostgres(node, context) ?? diagnoseRedis(node);

		if (diagnosis) {
			return diagnosis;
		}
	}

	return undefined;
}

/**
 * The classifiable part of a failure whose other driver text must not be kept: the code, the
 * SQLSTATE and, for these classes, a message holding only identifiers and endpoints.
 */
function safeCause(error: unknown): Error | undefined {
	const context = { command: '', env: {} };

	const node = failureNodes(error).find(
		(candidate) => diagnosePostgres(candidate, context) ?? diagnoseRedis(candidate),
	);

	if (!node) {
		return undefined;
	}

	const message = property(node, 'message');

	return Object.assign(new Error(typeof message === 'string' ? message : ''), {
		code: property(node, 'code'),
		errno: property(node, 'errno'),
	});
}

/** What a command prints for `error` without --verbose. */
function presentError(error: unknown, context: FailureContext): string {
	if (!(error instanceof Error)) {
		return escapeTerminal(String(error));
	}

	const diagnosis = isBootRefusal(error) ? undefined : diagnoseFailure(error, context);

	// A failure may quote what a module of the application threw.
	const message = withoutSecrets(error.message, context.env);

	// A diagnosis may be the message itself: then only what to do about it is new.
	const said = diagnosis?.reason === escapeTerminal(error.message);

	return escapeTerminal(
		[
			message,
			diagnosis && (said ? diagnosis.fix : `${diagnosis.reason} ${diagnosis.fix}`),
			diagnosis || error.cause !== undefined || error instanceof AggregateError
				? VERBOSE_HINT
				: undefined,
		]
			.filter(Boolean)
			.join('\n'),
	);
}

/** What --verbose prints: the error with its causes, properties and stack, without secrets. */
function presentVerbose(error: unknown, env: EnvRecord): string {
	// The text is redacted, not the error: a frozen one or an extra property would keep them.
	return escapeTerminal(withoutSecrets(Bun.inspect(error, { colors: false }), env));
}

export type { FailureContext };
export { diagnoseFailure, grantGuide, isBootRefusal, presentError, presentVerbose, safeCause };
