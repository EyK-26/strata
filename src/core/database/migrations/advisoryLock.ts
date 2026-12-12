const MIGRATION_LOCK_KEY = 42_424_242;

type LockableDatabase = {
	unsafe<T>(query: string, params?: readonly unknown[]): Promise<T[]>;
};

/** Session-level primitive: the caller supplies an already pinned connection. */
async function withMigrationLock<T>(
	db: LockableDatabase,
	callback: () => Promise<T>,
	lockKey = MIGRATION_LOCK_KEY,
): Promise<T> {
	await db.unsafe('SELECT pg_advisory_lock($1)', [lockKey]);

	const errors: unknown[] = [];

	let result!: T;

	try {
		result = await callback();
	} catch (error) {
		errors.push(error);
	}
	try {
		await db.unsafe('SELECT pg_advisory_unlock($1)', [lockKey]);
	} catch (error) {
		errors.push(error);
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length > 1) {
		throw new AggregateError(errors, 'Migration work and lock release failed.');
	}

	return result;
}

export { MIGRATION_LOCK_KEY, withMigrationLock };
