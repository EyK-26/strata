import { expect, test } from 'bun:test';

import { createDatabaseReadinessBindings } from '../../src/bootstrap/databaseReadiness';

test('the readiness queries are cancelled when startup is aborted', async () => {
	const sent: (object | undefined)[] = [];

	const pool = {
		async execute(_statement: unknown, options?: object) {
			sent.push(options);

			return [
				sent.length === 1
					? { server_version_num: '190000' }
					: { name: 'app', superuser: false, bypass_rls: false, owns_tables: false },
			];
		},
	};

	const [declaration] = createDatabaseReadinessBindings('main', {
		TENANCY_DRIVER: 'rls',
		DATABASE_URL: 'postgres://app:secret@localhost/app',
	});

	const resource = (
		declaration as unknown as {
			create(manager: unknown): { open(signal: AbortSignal): Promise<unknown> };
		}
	).create({ connection: () => pool });

	const { signal } = new AbortController();

	await resource.open(signal);

	expect(sent.length).toBe(2);
	expect(sent).toEqual([
		{ signal, cancel: signal },
		{ signal, cancel: signal },
	]);
});
