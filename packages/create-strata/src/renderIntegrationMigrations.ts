import { capability, renderCapabilityMigration } from '#cli/capabilities';

import type { Decisions } from './decisions.ts';

/** The migration files of the integrations the application starts with. */
export function renderIntegrationMigrations({
	extras,
	workspaces,
}: Decisions): Readonly<Record<string, string>> {
	const selected = [
		...(extras.webhooks ? (['webhooks'] as const) : []),
		...(extras.billing ? (['billing'] as const) : []),
	];

	const migrations = selected.flatMap((name) => capability(name).migration ?? []);

	return Object.fromEntries(
		migrations.map((migration, index) => {
			// The account schema and the outbox are migrations 1 and 2; SCIM and MFA add none.
			const file = `${String(index + 4).padStart(4, '0')}_${migration.suffix}`;

			return [
				`db/migrations/${file}.ts`,
				renderCapabilityMigration(migration, file, { rls: workspaces }),
			];
		}),
	);
}
