import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import { writeComposition } from '../../scripts/generated-app.ts';
import { composeIntegrations } from '../../src/bootstrap/integrations/compose';
import type { Migration } from '../../src/core/database/migrations/types';
import type { PostgresRuntimeGrants } from '../../src/core/tenant/postgresAppRole';

import { fixtureLayers, parseFixtureArgs } from './starterFixture.ts';

type Tenancy = 'rls' | 'none';

/** Every optional schema the starter can render for one tenancy profile. */
function fullStarterArgs(name: string, tenancy: Tenancy): string[] {
	return [
		name,
		'--yes',
		'--frontend=react',
		'--auth=cookie-token',
		'--api-tokens',
		'--email-verification',
		'--mfa',
		`--tenancy=${tenancy}`,
		'--saml',
		'--scim',
		'--billing',
		'--webhooks',
		'--passkeys',
	];
}

const frameworkSpecifier = /"(@getstrata\/(?:core|bootstrap)\/[^"]+)"/g;

/** Generated migration sources import the published package; resolve it to this checkout. */
async function importMigration(file: string, root: string): Promise<Migration> {
	const source = (await readFile(file, 'utf8')).replace(
		frameworkSpecifier,
		(_match, specifier: string) => JSON.stringify(import.meta.resolve(specifier)),
	);

	const target = join(root, `${crypto.randomUUID()}.ts`);

	await writeFile(target, source);
	const { default: migration }: { default: Migration } = await import(target);

	return migration;
}

/** The runtime grants a generated RLS app declares (`src/db/runtimeGrants.ts`). */
/** What `migrate` applies: the app's declarations over those of its integrations. */
async function generatedRuntimeGrants(app: string): Promise<PostgresRuntimeGrants> {
	const { runtimeGrants }: { runtimeGrants: PostgresRuntimeGrants } = await import(
		join(app, 'src/db/runtimeGrants.ts')
	);

	return {
		...composeIntegrations({ billing: true, webhooks: true }, 'rls').runtimeGrants,
		...runtimeGrants,
	};
}

/** Migrations rendered by a full-feature generated app, in their on-disk order. */
async function withGeneratedStarterMigrations<T>(
	tenancy: Tenancy,
	work: (migrations: readonly Migration[], app: string) => Promise<T>,
): Promise<T> {
	const root = await mkdtemp(join(tmpdir(), 'strata-generated-migrations-'));

	try {
		const app = join(root, 'app');

		generateProject({
			projectName: 'migrations',
			targetDir: app,
			layers: fixtureLayers(parseFixtureArgs(fullStarterArgs('migrations', tenancy))),
			templateRoot: resolveTemplateRoot(),
		});
		writeComposition(app);

		const directory = join(app, 'src/db/migrations');

		const files = (await readdir(directory)).filter((file) => /^\d{4}_.+\.ts$/.test(file)).sort();

		const migrations: Migration[] = [];

		for (const file of files) {
			migrations.push(await importMigration(join(directory, file), root));
		}

		return await work(migrations, app);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}

export { fullStarterArgs, generatedRuntimeGrants, withGeneratedStarterMigrations };
