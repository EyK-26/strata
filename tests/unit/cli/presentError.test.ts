import { expect, test } from 'bun:test';

import { diagnoseFailure, presentError, presentVerbose, safeCause } from '#cli/presentError';
import { PersistenceError } from '#core/database/errors';

const HINT = 'Run the command again with --verbose to print the underlying error.';

const env = {
	DATABASE_URL: 'postgres://app_runtime:hunter2-runtime@db.internal:5432/shop',
	OPERATIONS_DATABASE_URL: 'postgres://app_operations:hunter2-ops@db.internal:5432/shop',
};

function postgres(errno: string | undefined, message: string, code = 'ERR_POSTGRES_SERVER_ERROR') {
	return Object.assign(new Error(message), { code, errno });
}

const coded = (code: string) => Object.assign(new Error(`connect ${code}`), { code });

const present = (error: unknown, command = 'workspace:create', environment: object = env) =>
	presentError(error, { command, env: { ...environment } });

test('a refused privilege names the object, the login in use and the guide, never its password', () => {
	const error = new PersistenceError('DATABASE_OPERATION_FAILED', {
		cause: postgres('42501', 'permission denied for table workspaces'),
	});

	const text = present(error);

	expect(text).toStartWith('Database operation failed.\n');
	expect(text).toContain('permission denied for table workspaces (SQLSTATE 42501)');
	expect(text).toContain('login "app_operations" (OPERATIONS_DATABASE_URL)');
	expect(text).toContain(
		'docs/database-roles.md (PostgreSQL provisioning guide, operations login)',
	);
	expect(text).toEndWith(HINT);
	expect(text).not.toContain('hunter2');
	expect(present(error, 'db:seed')).toContain(
		'login "app_runtime" (DATABASE_URL) or "app_operations" (OPERATIONS_DATABASE_URL)',
	);
	expect(present(error, 'migrate')).toContain('login "app_runtime" (DATABASE_URL)');
	expect(
		present(error, 'migrate:status', {
			...env,
			MIGRATION_DATABASE_URL: 'postgres://app_owner:x@db.internal/shop',
		}),
	).toContain('login "app_owner" (MIGRATION_DATABASE_URL)');
	expect(
		present(error, 'queue:work', { APP_DATABASE_URL: env.DATABASE_URL, DATABASE_URL: 'ignored' }),
	).toContain('login "app_runtime" (APP_DATABASE_URL)');
	expect(present(error, 'queue:work', { DATABASE_URL: 'not a url' })).toContain(
		'the configured database login',
	);
	expect(present(error, 'queue:work', { DATABASE_URL: 'postgres://localhost/shop' })).toContain(
		'the configured database login',
	);
});

test('a row refused by row-level security is not reported as a missing grant', () => {
	expect(
		diagnoseFailure(postgres('42501', 'new row violates row-level security policy'), {
			command: 'db:seed',
			env,
		}),
	).toBeUndefined();
});

test.each([
	['42P01', 'relation "failed_job" does not exist'],
	['42703', 'column "email_lookup" does not exist'],
])('SQLSTATE %s says the schema is behind', (errno, message) => {
	const text = present(postgres(errno, message), 'queue:failed');

	expect(text).toContain('The database schema is behind the application: ');
	expect(text).toContain('`bun strata migrate`');

	// A migration that fails this way is wrong itself.
	for (const command of ['migrate', 'migrate:rollback']) {
		expect(present(postgres(errno, message), command)).not.toContain('schema is behind');
	}
});

test('refused connections and credentials say which service', () => {
	expect(present(postgres('28P01', 'password authentication failed'))).toContain(
		'PostgreSQL rejected the login "app_operations" (OPERATIONS_DATABASE_URL) (SQLSTATE 28P01).',
	);
	expect(
		present(postgres(undefined, 'Failed to connect', 'ERR_POSTGRES_CONNECTION_REFUSED')),
	).toContain('Cannot connect to PostgreSQL.');
	expect(present(postgres('53300', 'sorry, too many clients already'))).toContain(
		'PostgreSQL has no free connection. Lower DB_POOL_MAX or raise max_connections.',
	);
	// Either cause ends in the same wait, so the advice names both.
	expect(present(coded('ERR_POSTGRES_POOL_TIMEOUT'))).toMatch(
		/No PostgreSQL connection was available in time\. .*raise DB_POOL_MAX; otherwise check that the server/,
	);
	expect(present(coded('ERR_REDIS_AUTHENTICATION_FAILED'))).toContain(
		'Redis rejected the credentials.',
	);

	for (const code of ['ERR_REDIS_CONNECTION_CLOSED', 'ERR_QUEUE_REDIS_DEADLINE']) {
		expect(present(coded(code))).toContain('Cannot connect to Redis.');
	}

	expect(diagnoseFailure(coded('ERR_REDIS_OTHER'), { command: 'up', env })).toBeUndefined();
});

test('causes and aggregated errors are searched; anything else keeps the command message', () => {
	const inner = new Error('wrapper', { cause: coded('ERR_REDIS_CONNECTION_CLOSED') });

	const aggregate = new AggregateError([new Error('first'), inner], 'Outbox shutdown failed.');

	expect(present(aggregate)).toStartWith('Outbox shutdown failed.\nCannot connect to Redis.');
	expect(present(new AggregateError([], 'Plain failure.'))).toBe(`Plain failure.\n${HINT}`);
	expect(present(new Error('Usage: nothing else.'))).toBe('Usage: nothing else.');
	expect(present(new Error('Generic.', { cause: 'text' }))).toBe(`Generic.\n${HINT}`);
	expect(present('thrown text')).toBe('thrown text');
	expect(
		present(
			Object.assign(new Error('Refused: x.', { cause: inner }), { code: 'STRATA_BOOT_REFUSAL' }),
		),
	).toBe(`Refused: x.\n${HINT}`);

	const hostile = new Proxy(new Error('hostile'), {
		get(_target, key) {
			if (key === 'message') {
				return 'hostile';
			}

			throw new Error('trap');
		},
	});

	expect(diagnoseFailure(new AggregateError([hostile]), { command: 'up', env })).toBeUndefined();
});

test.each([
	"NOPERM User shop has no permissions to run the 'evalsha' command",
	"ERR ACL failure in script: User shop has no permissions to run the 'time' command script: 616, on @user_script:1.",
])('a right that Redis refuses is named among the failures of a worker: %s', (reply) => {
	const refused = () => Object.assign(new Error(reply), { code: 'ERR_REDIS_SERVER_ERROR' });

	expect(present(new AggregateError([refused(), refused()], 'Queue worker attempts failed.'))).toBe(
		`Queue worker attempts failed.\nRedis refuses a command or a key to the user of REDIS_URL. Grant the rights that the deployment guide lists.\n${HINT}`,
	);
});

test('another error that Redis replies with keeps the command message', () => {
	const wrong = Object.assign(new Error('WRONGTYPE Operation against a key'), {
		code: 'ERR_REDIS_SERVER_ERROR',
	});

	expect(present(wrong)).toBe('WRONGTYPE Operation against a key');
});

test('safeCause keeps only what classifies a failure', () => {
	const driver = Object.assign(postgres('42501', 'permission denied for table users'), {
		query: 'INSERT INTO users VALUES (secret)',
	});

	const kept = safeCause(new Error('outer secret', { cause: driver }));

	expect(kept?.message).toBe('permission denied for table users');
	expect(kept).toMatchObject({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '42501' });
	expect(Object.hasOwn(kept ?? {}, 'query')).toBe(false);
	expect(safeCause(new Error('secret'))).toBeUndefined();
});

test('the workspace schema check says what it refused, however it is wrapped', () => {
	const sentence =
		'PostgreSQL workspace schema validation failed: notes.notes_parent_fkey (foreign key between workspace tables must pair their workspace_id columns).';

	const printed = presentError(
		new Error('Migration 0200_notes failed during up.', { cause: new Error(sentence) }),
		{ command: 'migrate', env: {} },
	);

	expect(printed).toContain('Migration 0200_notes failed during up.\n');
	expect(printed).toContain(`${sentence} Force RLS`);
});

// C0 but the line break, DEL, C1, the separators and the bidirectional controls.
const HOSTILE = 'fk\u001b[31mred\u0007\r\u007f\u009b\u061c\u200f\u2028\u2029\u202e\u2066';

const CONTROL = /(?!\n)[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;

test('nothing a command prints for a failure can drive the terminal', () => {
	const sentence = `PostgreSQL workspace schema validation failed: ${HOSTILE} (view).`;

	const context = { command: 'model:check', env: {} };

	const outputs = [
		// The diagnosis is the message: said once.
		presentError(new Error(sentence), context),
		// The diagnosis comes from a cause.
		presentError(new Error(`Failed ${HOSTILE}`, { cause: new Error(sentence) }), context),
		presentError(HOSTILE, context),
		presentVerbose(
			new Error(HOSTILE, {
				cause: Object.assign(new Error(sentence), { constraint: HOSTILE }),
			}),
			{},
		),
	];

	for (const output of outputs) {
		expect(CONTROL.test(output)).toBe(false);
		expect(output).toContain('fk\\u001b[31mred');
	}

	expect(outputs[0]?.split('workspace schema validation failed')).toHaveLength(2);
	expect(outputs[3]).toContain('constraint');
});

test('a key to a parent without the unique constraint names the parent and what it needs', () => {
	const refused = Object.assign(
		new Error(
			'there is no unique constraint matching given keys for referenced table "api_tokens"',
		),
		{ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '42830' },
	);

	const printed = presentError(new Error('Migration 0002 failed during up.', { cause: refused }), {
		command: 'migrate',
		env: {},
	});

	expect(printed).toContain('api_tokens needs a unique constraint on the referenced columns');
	// Nothing here knows the application has workspaces.
	expect(printed).not.toContain('workspace');
});

test('a load failure is printed without the secrets of the environment', () => {
	const refusal = Object.assign(
		new TypeError('Cannot load src/policies/A.ts: bad key s3cret-value'),
		{
			code: 'STRATA_BOOT_REFUSAL',
		},
	);

	expect(
		presentError(refusal, { command: 'route:list', env: { SESSION_SECRET: 's3cret-value' } }),
	).toBe('Cannot load src/policies/A.ts: bad key [redacted]');
});

test('--verbose prints no secret, whether it sits in a property of a cause or a frozen error', () => {
	const env = { SESSION_SECRET: 'session-secret-value-0123' };

	const cause = Object.assign(new Error('refused'), { sent: env.SESSION_SECRET });

	const frozen = Object.freeze(
		new Error(`cannot sign with ${env.SESSION_SECRET} at postgres://app:hunter22@db/shop`),
	);

	const printed = presentVerbose(new AggregateError([frozen], 'Failed.', { cause }), env);

	expect(printed).toContain('[redacted]');
	expect(printed).not.toContain(env.SESSION_SECRET);
	expect(printed).not.toContain('hunter22');
});
