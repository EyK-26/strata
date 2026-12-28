/**
 * The account schema with workspaces in a database of its own, as production migrates it: the
 * owner is no superuser, so forced row-level security binds the functions it owns too.
 */
import type { SQL, TransactionSQL } from 'bun';

import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { grantPostgresAppRolePrivileges } from '../../src/core/workspace/postgresAppRole';

import {
	capturePostgresFailure,
	withPostgresProvisioningFixture,
} from './postgresProvisioningFixture';

type Statements = Pick<SQL | TransactionSQL, 'unsafe'>;

/** The settings a transaction of the application makes. */
export interface AccountScope {
	readonly workspace?: string;
	readonly identifier?: string;
}

export interface AccountDatabase {
	/** A superuser, whom no policy binds. */
	readonly admin: SQL;
	/** The login that migrates, which owns the tables. */
	readonly owner: SQL;
	/** Another connection of the login the application runs as. */
	runtime(): SQL;
	/** Runs `work` as the application in one scope, and rolls it back. */
	within<T>(
		scope: AccountScope | undefined,
		work: (tx: TransactionSQL) => Promise<T>,
		database?: SQL,
	): Promise<T>;
}

export async function enterScope(
	tx: Statements,
	{ workspace = '', identifier = '' }: AccountScope,
): Promise<void> {
	await tx.unsafe(
		"SELECT set_config('app.workspace_id', $1, true), set_config('app.account_identifier', $2, true)",
		[workspace, identifier],
	);
}

/** How many rows a statement returns, or the SQLSTATE that refuses it, in its own savepoint. */
export async function outcomeOf(tx: TransactionSQL, text: string): Promise<number | string | null> {
	let rows = 0;

	const refusal = await capturePostgresFailure(() =>
		tx.savepoint(async (savepoint) => {
			rows = (await savepoint.unsafe(text)).length;
		}),
	);

	return refusal ?? rows;
}

/** The first column of every row. */
export async function valuesOf(tx: Statements, text: string): Promise<unknown[]> {
	const rows: Record<string, unknown>[] = await tx.unsafe(text);

	return rows.map((row) => Object.values(row)[0]);
}

export async function withAccountDatabase(
	work: (database: AccountDatabase) => Promise<void>,
): Promise<void> {
	await withPostgresProvisioningFixture(async (fixture) => {
		const { admin, ownerRole, runtimeRole } = fixture;

		await admin.unsafe(`ALTER SCHEMA public OWNER TO ${ownerRole}`);
		await createAccountSchemaMigration('0001_account_schema', { rls: true }).up(fixture.owner);
		await grantPostgresAppRolePrivileges(fixture.owner, {
			database: fixture.databases[0],
			role: runtimeRole,
			rls: true,
		});

		const rolledBack = new Error('rolled back');

		await work({
			admin,
			owner: fixture.owner,
			runtime: () => fixture.connection(runtimeRole),
			async within(scope, run, database = fixture.runtime) {
				const result = Promise.withResolvers<Awaited<ReturnType<typeof run>>>();

				try {
					await database.begin(async (tx) => {
						if (scope) {
							await enterScope(tx, scope);
						}

						result.resolve(await run(tx));
						throw rolledBack;
					});
				} catch (error) {
					if (error !== rolledBack) {
						throw error;
					}
				}

				return await result.promise;
			},
		});
	});
}
