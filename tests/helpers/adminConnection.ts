import type { MigrationDatabase } from '#core/database/migrations/types';
import { openPostgresAdminConnection } from '#core/workspace/enableWorkspaceRls';

/** Runs `work` on the migration connection of a test database, granting nothing afterwards. */
export async function withAdminConnection<T>(
	{ url }: { readonly url: string },
	migrationUrl: string,
	work: (database: MigrationDatabase) => Promise<T>,
): Promise<T> {
	const connection = await openPostgresAdminConnection({
		runtimeUrl: url,
		migrationUrl,
		production: false,
	});

	try {
		return await work(connection);
	} finally {
		await connection.close?.();
	}
}
