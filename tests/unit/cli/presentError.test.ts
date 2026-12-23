import { expect, test } from 'bun:test';

import { PersistenceError } from '@getstrata/core/database/errors';

import {
	diagnoseFailure,
	presentError,
	safeCause,
} from '../../../packages/strata-cli/src/presentError';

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
		cause: postgres('42501', 'permission denied for table tenant'),
	});

	const text = present(error);

	expect(text).toStartWith('Database operation failed.\n');
	expect(text).toContain('permission denied for table tenant (SQLSTATE 42501)');
	expect(text).toContain('login "app_operations" (OPERATIONS_DATABASE_URL)');
	expect(text).toContain('Externally provisioned databases and roles');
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
});

test('refused connections and credentials say which service', () => {
	expect(present(postgres('28P01', 'password authentication failed'))).toContain(
		'PostgreSQL rejected the login "app_operations" (OPERATIONS_DATABASE_URL) (SQLSTATE 28P01).',
	);
	expect(
		present(postgres(undefined, 'Failed to connect', 'ERR_POSTGRES_CONNECTION_REFUSED')),
	).toContain('Cannot connect to PostgreSQL.');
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
