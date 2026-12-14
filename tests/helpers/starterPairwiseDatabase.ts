/** Native resources owned by one profile; no dependency install and no shared schema reset. */
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';

import { GeneratedSecurityAppOwner } from './generatedSecurityAppOwner';

export function starterLocalFixtureUrl(
	value: string | undefined,
	protocols: readonly string[],
): URL {
	assert.ok(value, 'Native profile qualification requires local fixture credentials');
	const url = new URL(value);

	assert.ok(protocols.includes(url.protocol), 'Unexpected local fixture protocol');
	assert.ok(
		['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
		'Only loopback fixtures are allowed',
	);

	return url;
}

export async function createStarterPairwiseDatabase(
	engine: 'sqlite' | 'postgres',
	tenancy: 'none' | 'column' | 'rls' = 'none',
) {
	const databaseName = `generated_security_${crypto.randomUUID().replaceAll('-', '')}`;

	const owner = new GeneratedSecurityAppOwner(databaseName);

	const setup = (async () => {
		owner.admit();
		const root = await mkdtemp(join(tmpdir(), 'strata-pairwise-db-'));

		owner.root = root;
		owner.admit();
		let migrationUrl: string;

		let runtimeUrl: string;

		let operationsUrl: string | undefined;

		if (engine === 'sqlite') {
			migrationUrl = runtimeUrl = `sqlite:${join(root, 'app.sqlite')}`;
		} else {
			const admin = starterLocalFixtureUrl(process.env.MIGRATION_DATABASE_URL, [
				'postgres:',
				'postgresql:',
			]);

			const runtime = starterLocalFixtureUrl(
				process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL,
				['postgres:', 'postgresql:'],
			);

			const control = new URL(admin);

			control.pathname = '/postgres';
			owner.connectionAttempted = true;
			owner.postgres = new SQL(postgresUrlOptions(control.href));
			owner.database = 'attempted';
			await owner.postgres.unsafe(`CREATE DATABASE ${databaseName}`);
			owner.database = 'acquired';
			owner.admit();
			admin.pathname = runtime.pathname = `/${databaseName}`;
			migrationUrl = admin.href;
			runtimeUrl = runtime.href;

			if (tenancy === 'rls') {
				operationsUrl = await owner.provisionOperationsRole(admin.href, runtime.href);
			}
		}

		return { migrationUrl, runtimeUrl, operationsUrl, close: owner.close };
	})();

	try {
		const fixture = await owner.observeSetup(setup);

		owner.handoff();

		return fixture;
	} catch (error) {
		return owner.failSetup(error);
	}
}
