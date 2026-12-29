/**
 * An application with accounts on a database of its own, for `useApplication`: its logins, its
 * migrations and an environment to boot with.
 */
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SQL, type TransactionSQL } from 'bun';

import { postgresUrlOptions } from '#core/database/postgresNative';
import type { TransactionSession } from '#core/database/session';

import { encryptionKeyring } from './encryptionKeyring';
import { openAccount } from './openAccount';
import { createPostgresWireCounter } from './postgresWireCounter';
import { testDatabase } from './testDatabase';

/** The path of a framework source, quoted for the text of a migration. */
export const source = (path: string) => JSON.stringify(resolve(import.meta.dir, '../../src', path));

export function accountApplication(
	label: string,
	{
		rls,
		environment = {},
		migrations = {},
		root = mkdtempSync(join(tmpdir(), `strata-${label}-`)),
	}: {
		readonly rls: boolean;
		readonly environment?: Readonly<Record<string, string>>;
		/** The text of the migrations after those of the framework and the accounts, by name. */
		readonly migrations?: Readonly<Record<string, string>>;
		/** The application's directory, where pages must resolve from it; a new one by default. */
		readonly root?: string;
	},
) {
	const database = testDatabase(label);

	const wire = createPostgresWireCounter(database.urls.TEST_DATABASE_URL, 0);

	const urls = wire.through(database.urls);

	const files = {
		'0001_framework': `import { createFrameworkSchemaMigration } from ${source('core/database/migrations/runner.ts')};
export default createFrameworkSchemaMigration('0001_framework', { rls: ${rls} });`,
		'0002_accounts': `import { createAccountSchemaMigration } from ${source('bootstrap/auth/accountSchema.ts')};
export default createAccountSchemaMigration('0002_accounts', { rls: ${rls} });`,
		...migrations,
	};

	return {
		root,
		/** The server's superuser login, for what a test reads past the application. */
		server: database.server,
		/** Counts the statements the application's logins send. */
		wire,
		environment: {
			APP_ENV: 'test',
			OTEL_SDK_DISABLED: 'true',
			APP_NAME: '',
			APP_KEY_PREFIX: '',
			SESSION_SECRET: `${label}-session-secret-of-sufficient-length`,
			SIGNED_URL_SECRET: `${label}-signing-secret-of-sufficient-length`,
			TOKEN_HASH_PEPPER: `${label}-token-pepper-of-sufficient-length`,
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			...urls,
			TEST_OPERATIONS_DATABASE_URL: rls ? String(urls.TEST_OPERATIONS_DATABASE_URL) : '',
			...environment,
		},
		async create() {
			const directory = join(root, 'src/db/migrations');

			await mkdir(directory, { recursive: true });
			await writeFile(join(root, 'src/app.ts'), '');

			for (const [name, text] of Object.entries(files)) {
				await writeFile(join(directory, `${name}.ts`), text);
			}

			await database.create();
		},
		async drop() {
			wire.stop();
			await database.drop();
			await rm(root, { recursive: true, force: true });
		},
	};
}

/** Makes the account a member of the workspace that `db` works in. */
export async function enrol(
	db: Pick<TransactionSession, 'execute'>,
	id: number,
	status: 'active' | 'suspended' = 'active',
): Promise<void> {
	await openAccount(db, id);
	await db.execute({
		text: "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES (app_current_workspace_id(), $1, 'member', $2)",
		params: [id, status],
	});
}

/**
 * What `work` answers when it starts after another transaction, on the login of `url`, ran
 * `statement`, and whether it waited for the end of that transaction. `meanwhile` runs in the
 * transaction while the work waits.
 */
export async function duringTransaction<T>(
	url: string | undefined,
	statement: string,
	work: () => Promise<T>,
	meanwhile?: (tx: TransactionSQL) => Promise<void>,
): Promise<{ readonly waited: boolean; readonly answer: T }> {
	const other = new SQL({ ...postgresUrlOptions(String(url)), max: 1 });

	let answered = false;

	try {
		const { waited, answer } = await other.begin(async (tx) => {
			await tx.unsafe(statement);

			// In an object: a transaction would await the promise itself, and the work awaits its end.
			const started = { answer: work() };

			const settle = () => {
				answered = true;
			};

			void started.answer.then(settle, settle);

			while (!answered) {
				const [waiting] = await tx.unsafe<{ found: boolean }[]>(
					'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))) AS found',
				);

				if (waiting?.found) {
					await meanwhile?.(tx);

					return { ...started, waited: true };
				}
			}

			return { ...started, waited: false };
		});

		return { waited, answer: await answer };
	} finally {
		await other.close();
	}
}
