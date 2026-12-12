import type { StarterFeaturePlan } from './featurePlan.ts';

const GENERATED_POSTGRES_APP_ROLE = 'strata_app';

const GENERATED_POSTGRES_APP_PASSWORD = 'dev-strata-app-change-me';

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

function defaultMigrationDatabaseUrl(projectName: string): string {
	const database = appDatabaseName(projectName);

	return `postgresql://postgres:${GENERATED_POSTGRES_SUPERUSER_PASSWORD}@localhost:5432/${database}`;
}

export {
	appDatabaseName,
	defaultDatabaseUrl,
	defaultMigrationDatabaseUrl,
	GENERATED_POSTGRES_APP_PASSWORD,
	GENERATED_POSTGRES_APP_ROLE,
	GENERATED_POSTGRES_SUPERUSER_PASSWORD,
	usesComposePostgres,
};
