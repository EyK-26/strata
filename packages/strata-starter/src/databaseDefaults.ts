import type { StarterFeaturePlan } from './featurePlan.ts';
import type { StarterLayers } from './types.ts';

const GENERATED_POSTGRES_APP_ROLE = 'strata_app';

const GENERATED_POSTGRES_APP_PASSWORD = 'dev-strata-app-change-me';

const GENERATED_POSTGRES_SUPERUSER_PASSWORD = 'dev-postgres-change-me';

function appDatabaseName(projectName: string): string {
	return projectName.replace(/[^A-Za-z0-9_]/g, '_');
}

function usesComposePostgres(plan: StarterFeaturePlan): boolean {
	return plan.services.docker.includes('postgres');
}

function defaultDatabaseUrl(layers: StarterLayers, projectName: string): string {
	if (layers.database === 'sqlite') {
		return 'sqlite:./storage/app.sqlite';
	}

	const database = appDatabaseName(projectName);

	return `postgresql://${GENERATED_POSTGRES_APP_ROLE}:${GENERATED_POSTGRES_APP_PASSWORD}@localhost:5432/${database}`;
}

function defaultMigrationDatabaseUrl(layers: StarterLayers, projectName: string): string | null {
	if (layers.database !== 'postgres') {
		return null;
	}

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
