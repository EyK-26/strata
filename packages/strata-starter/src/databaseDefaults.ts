import { createHash } from 'node:crypto';

import type { StarterFeaturePlan } from './featurePlan.ts';

const GENERATED_POSTGRES_APP_ROLE = 'strata_app';

const GENERATED_POSTGRES_APP_PASSWORD = 'dev-strata-app-change-me';

const GENERATED_POSTGRES_OPERATIONS_PASSWORD = 'dev-strata-operations-change-me';

const GENERATED_POSTGRES_SUPERUSER_PASSWORD = 'dev-postgres-change-me';

function appDatabaseName(projectName: string): string {
	return projectName.replace(/[^A-Za-z0-9_]/g, '_');
}

function usesComposePostgres(plan: StarterFeaturePlan): boolean {
	return plan.services.docker.includes('postgres');
}

function defaultDatabaseUrl(projectName: string): string {
	const database = appDatabaseName(projectName);

	return `postgresql://${GENERATED_POSTGRES_APP_ROLE}:${GENERATED_POSTGRES_APP_PASSWORD}@localhost:5432/${database}`;
}

function operationsRoleName(projectName: string): string {
	const name = `strata_${appDatabaseName(projectName)}_operations`;

	return name.length <= 63
		? name
		: `${name.slice(0, 45)}_${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
}

function defaultOperationsDatabaseUrl(projectName: string): string {
	return `postgresql://${operationsRoleName(projectName)}:${GENERATED_POSTGRES_OPERATIONS_PASSWORD}@localhost:5432/${appDatabaseName(projectName)}`;
}

function defaultMigrationDatabaseUrl(projectName: string): string {
	const database = appDatabaseName(projectName);

	return `postgresql://postgres:${GENERATED_POSTGRES_SUPERUSER_PASSWORD}@localhost:5432/${database}`;
}

export {
	appDatabaseName,
	defaultDatabaseUrl,
	defaultMigrationDatabaseUrl,
	defaultOperationsDatabaseUrl,
	GENERATED_POSTGRES_APP_PASSWORD,
	GENERATED_POSTGRES_APP_ROLE,
	GENERATED_POSTGRES_OPERATIONS_PASSWORD,
	GENERATED_POSTGRES_SUPERUSER_PASSWORD,
	operationsRoleName,
	usesComposePostgres,
};
