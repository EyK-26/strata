import { expect, test } from 'bun:test';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	createSqlSamlRequestCache,
	SAML_REQUEST_TTL_MS,
} from '@getstrata/core/auth/saml/samlRequestStore';
import type { Migration } from '@getstrata/core/database/migrations/types';

import { compileStarterFeatures } from '../../packages/strata-starter/src/featurePlan';
import { defaultLayers } from '../../packages/strata-starter/src/presets';
import { renderStarterSchemaMigration } from '../../packages/strata-starter/src/renderMigrations';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

test('PostgreSQL SAML requests share scoped, atomic consumption and expire with the starter schema', () =>
	withIsolatedPostgres(async (fixture) => {
		using directory = mkdtempDisposableSync(join(tmpdir(), 'strata-saml-requests-'));

		const owner = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(fixture) },
		});

		try {
			await owner.run(async (database) => {
				const layers = defaultLayers();

				const plan = compileStarterFeatures({
					...layers,
					extras: { ...layers.extras, saml: true },
				});

				const schema = join(directory.path, '0001_starter_schema.ts');

				await Bun.write(schema, renderStarterSchemaMigration(plan));
				const { default: migration }: { default: Migration } = await import(schema);

				await database.transaction(async (selected) => {
					await migration.up({
						async unsafe<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
							return [...(await selected.execute<T>({ text, params }))];
						},
					});

					const before = Date.now();

					const saved = await createSqlSamlRequestCache(selected)('primary').saveAsync(
						'shared-id',
						'primary request',
					);

					expect(saved).toEqual({ value: 'primary request', createdAt: expect.any(Number) });
					expect(saved?.createdAt).toBeGreaterThanOrEqual(before);
					expect(saved?.createdAt).toBeLessThanOrEqual(Date.now());
					expect(
						await selected.execute({
							text: 'SELECT (1000 * EXTRACT(EPOCH FROM expires_at - CURRENT_TIMESTAMP))::integer AS lifetime_ms FROM auth_saml_requests',
							params: [],
						}),
					).toEqual([{ lifetime_ms: SAML_REQUEST_TTL_MS }]);
				});

				const cache = createSqlSamlRequestCache(database);

				const primary = cache('primary');

				const secondary = cache('secondary');

				const callback = createSqlSamlRequestCache(database)('primary');

				expect(await secondary.getAsync('shared-id')).toBeNull();
				await secondary.saveAsync('shared-id', 'secondary request');
				await primary.saveAsync('expired-id', 'expired request');
				await database.execute({
					text: 'UPDATE auth_saml_requests SET expires_at = CURRENT_TIMESTAMP WHERE value = $1',
					params: ['expired request'],
				});

				const savedRequests = () =>
					database.execute({
						text: 'SELECT value FROM auth_saml_requests ORDER BY value',
						params: [],
					});

				expect(await callback.getAsync('expired-id')).toBeNull();
				expect(await callback.consumeAsync('expired-id')).toBeNull();
				expect(await callback.removeAsync(null)).toBeNull();
				await expect(primary.saveAsync('shared-id', 'replacement')).rejects.toMatchObject({
					name: 'PersistenceError',
					code: 'DATABASE_UNIQUE_CONSTRAINT',
				});
				expect(await savedRequests()).toEqual([
					{ value: 'expired request' },
					{ value: 'primary request' },
					{ value: 'secondary request' },
				]);

				await secondary.saveAsync('fresh-id', 'fresh request');
				expect(await savedRequests()).toEqual([
					{ value: 'fresh request' },
					{ value: 'primary request' },
					{ value: 'secondary request' },
				]);
				expect(await callback.getAsync('shared-id')).toBe('primary request');
				const consumed = await Promise.all([
					primary.consumeAsync('shared-id'),
					callback.consumeAsync('shared-id'),
				]);

				expect(consumed).toHaveLength(2);
				expect(consumed).toContain(null);
				expect(consumed).toContain('primary request');
				expect(await primary.getAsync('shared-id')).toBeNull();
				expect(await secondary.removeAsync('shared-id')).toBe('secondary request');
				expect(await secondary.removeAsync('shared-id')).toBeNull();
				expect(await savedRequests()).toEqual([{ value: 'fresh request' }]);
			});
		} finally {
			await owner.close();
		}
	}, 'saml_requests'));
