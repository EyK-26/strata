import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createSqlOutboxBindings } from '#core/events/outbox/index';
import { POSTGRES_APP_ROLE_PASSWORD } from '#core/workspace/enableWorkspaceRls';
import { currentWorkspaceId } from '#core/workspace/workspaceContext';

import {
	resolveBootConfiguration,
	resolveBootEnvironment,
} from '../../src/bootstrap/application/configure';
import {
	type ApplicationInput,
	defineApplication,
} from '../../src/bootstrap/application/definition';
import { resolveDefinition } from '../../src/bootstrap/application/resolvedDefinition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { createHttpPersistence } from '../../src/bootstrap/httpPersistence';
import { resolveOperationsDatabase } from '../../src/bootstrap/operationsDatabase';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { SqlOutbox } from '../../src/core/events/outbox/sqlOutbox';
import { User } from '../helpers/definedUser';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { openingRoute } from '../helpers/openingRoute';
import { ensurePostgresAppRole } from '../helpers/postgresAppRole';
import { memberRoute } from '../helpers/routeRules';
import { isolateTablesSql } from '../helpers/workspaceTables';

const unavailable: PersistenceInvocation = async () => {
	throw new Error('Rejected configuration must not invoke persistence.');
};

test('workspaces of an unknown kind are refused at every programmatic entry point', () => {
	for (const workspaces of ['shared', 1, null, []]) {
		expect(() => defineApplication({ name: 'test', workspaces } as never)).toThrow(
			'"workspaces" is true, false or its options',
		);
	}

	expect(() => createHttpPersistence(unavailable, { workspaces: 'shared' } as never)).toThrow(
		'workspaces must be true or false',
	);
	expect(() =>
		createSqlOutboxBindings({
			invoke: unavailable,
			connection: 'test',
			workspaces: 'shared' as never,
			listeners: [],
		}),
	).toThrow('Explicit outbox owner, connection and workspaces');
	expect(() => new SqlOutbox({ workspaces: 'shared' } as never)).toThrow(
		'workspaces must be true or false',
	);
});

/** Whether the cache of a boot is partitioned by workspace. */
function partitioned(
	workspaces: ApplicationInput['workspaces'],
	workspaceScoped?: boolean,
): boolean | undefined {
	const definition = resolveDefinition(
		defineApplication({
			name: 'test',
			workspaces,
			auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
			cache: { workspaceScoped },
			register: {},
		}),
		'.',
	);

	const environment = resolveBootEnvironment(definition, {
		APP_ENV: 'test',
		DATABASE_URL: 'postgres://app@localhost/test',
		...(workspaces ? { OPERATIONS_DATABASE_URL: 'postgres://operator@localhost/test' } : {}),
	});

	return resolveBootConfiguration(definition, environment, false).serviceConfig.cacheOptions
		.workspaceScoped;
}

test('the cache has a part for each workspace unless the definition says otherwise', () => {
	for (const some of [true, {}, { subdomains: true }]) {
		expect(partitioned(some)).toBe(true);
		expect(partitioned(some, false)).toBe(false);
	}

	for (const none of [undefined, false]) {
		expect(partitioned(none)).toBe(false);
		expect(partitioned(none, true)).toBe(true);
	}
});

test('an application with workspaces needs operations, and one without them has none', () => {
	for (const workspaces of [false, true]) {
		expect(
			createSqlOutboxBindings({
				invoke: unavailable,
				connection: 'test',
				workspaces,
				listeners: [],
				...(workspaces ? { operations: { connection: 'operations', invoke: unavailable } } : {}),
			}).services,
		).toHaveLength(1);
	}

	const main = { url: 'postgres://app@localhost/test' };

	expect(resolveOperationsDatabase({}, main, false)).toBeUndefined();
	expect(() => resolveOperationsDatabase({}, main, true)).toThrow(
		'explicit OPERATIONS_DATABASE_URL',
	);
	expect(
		resolveOperationsDatabase(
			{ OPERATIONS_DATABASE_URL: 'postgres://operator@localhost/test' },
			main,
			true,
		)?.url,
	).toBe('postgres://operator@localhost/test');
});

test('HTTP keeps workspace 1 without workspaces, and selects and isolates the trusted one with them', () =>
	withIsolatedPostgres(async (database) => {
		const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await admin.unsafe(
				'CREATE TABLE plain_notes (id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL)',
			);
			await admin.unsafe(
				'CREATE TABLE private_notes (id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL)',
			);
			await admin.unsafe('INSERT INTO plain_notes VALUES (1, 1), (2, 2)');
			await admin.unsafe('INSERT INTO private_notes VALUES (1, 1), (2, 2)');
			await admin.unsafe(isolateTablesSql('private_notes'));
			await ensurePostgresAppRole(admin, { database: database.name });
			const url = new URL(database.url);

			url.username = 'strata_app';
			url.password = POSTGRES_APP_ROLE_PASSWORD;
			const fixture = await createNativePersistenceApplication({
				main: { url: url.href },
			});

			try {
				const invoke = createPersistenceInvocation(fixture.application);

				for (const workspaces of [false, true]) {
					const http = createHttpPersistence(invoke, {
						workspaces,
						production: false,
						allowWorkspaceDevHeaders: true,
						metadata: () => ({
							authenticate: async () => ({
								status: 'absent' as const,
								user: null,
								credentialSource: null,
							}),
							memberships: async () => [],
							workspaceAbilities: () => [],
							workspace: async (id) => ({ id, slug: `workspace-${id}` }),
						}),
					});

					const response = await http(
						new Request('http://localhost/notes', { headers: { 'x-workspace-id': '2' } }),
						openingRoute(async (_request, ports) => {
							const notes = await ports.database.execute({
								text: workspaces
									? 'SELECT id, workspace_id FROM private_notes ORDER BY id'
									: 'SELECT id, workspace_id FROM plain_notes ORDER BY id',
								params: [],
							});

							const [setting] = await ports.database.execute({
								text: "SELECT NULLIF(current_setting('app.workspace_id', true), '') AS workspace",
								params: [],
							});

							return Response.json({ workspace: currentWorkspaceId(), notes, setting });
						}),
						memberRoute,
					);

					expect(await response.json()).toEqual(
						workspaces
							? {
									workspace: 2,
									notes: [{ id: 2, workspace_id: 2 }],
									setting: { workspace: '2' },
								}
							: {
									workspace: 1,
									notes: [
										{ id: 1, workspace_id: 1 },
										{ id: 2, workspace_id: 2 },
									],
									setting: { workspace: null },
								},
					);
				}

				await fixture.run(async (selected) => {
					expect(
						await selected.execute({
							text: 'SELECT id FROM private_notes',
							params: [],
						}),
					).toEqual([]);
				});
			} finally {
				await fixture.close();
			}
		} finally {
			await admin.close();
		}
	}, 'workspace_modes'));
