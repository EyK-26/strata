import assert from 'node:assert/strict';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';

function identifier(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

/** A fixture-only operations login. Drop it after dropping its target database. */
export async function createOperationsRole(
	migrationUrl: string,
	onAttempt?: (role: string) => void,
): Promise<{ url: string; role: string; drop(): Promise<void> }> {
	const url = new URL(migrationUrl);

	assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
	const database = decodeURIComponent(url.pathname.slice(1));

	assert.ok(database, 'An explicit fixture database is required');
	const migrationRole = identifier(decodeURIComponent(url.username));

	const role = `qops_${crypto.randomUUID().replaceAll('-', '').slice(0, 18)}`;

	const password = crypto.randomUUID().replaceAll('-', '');

	const controlUrl = new URL(migrationUrl);

	controlUrl.pathname = '/postgres';
	let dropped: Promise<void> | undefined;

	const drop = () =>
		(dropped ??= (async () => {
			const control = new SQL({ ...postgresUrlOptions(controlUrl.href), max: 1 });

			try {
				await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
				const rows = await control.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]);

				assert.equal(rows.length, 0, 'Owned operations role remains present');
			} finally {
				await control.close();
			}
		})());

	const target = new SQL({ ...postgresUrlOptions(migrationUrl), max: 1 });

	let attempted = false;

	try {
		const existing = await target.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]);

		assert.equal(existing.length, 0, 'Operations fixture role must be newly owned');
		attempted = true;
		onAttempt?.(role);
		await target.begin(async (transaction) => {
			for (const text of [
				`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS`,
				`GRANT CONNECT ON DATABASE ${identifier(database)} TO ${role}`,
				`GRANT USAGE ON SCHEMA public TO ${role}`,
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
				`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,
				`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrationRole} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
				`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrationRole} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
			]) {
				await transaction.unsafe(text);
			}
		});
		await target.close();
	} catch (primary) {
		const errors: unknown[] = [primary];

		try {
			await target.close();
		} catch (error) {
			errors.push(error);
		}

		if (!attempted) {
			if (errors.length === 1) {
				throw primary;
			}

			throw new AggregateError(errors, 'Operations role setup and cleanup failed');
		}

		// Transactions roll setup back. Reconcile an uncertain commit before losing its receipt.
		const reconcile = new SQL({ ...postgresUrlOptions(migrationUrl), max: 1 });

		try {
			const present = await reconcile.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [
				role,
			]);

			if (present.length) {
				await reconcile.unsafe(`DROP OWNED BY ${role}`);
			}
		} catch (error) {
			errors.push(error);
		} finally {
			try {
				await reconcile.close();
			} catch (error) {
				errors.push(error);
			}
		}
		try {
			await drop();
		} catch (error) {
			errors.push(error);
		}

		if (errors.length === 1) {
			throw primary;
		}

		throw new AggregateError(errors, 'Operations role setup and cleanup failed');
	}
	url.username = role;
	url.password = password;

	return { url: url.href, role, drop };
}
