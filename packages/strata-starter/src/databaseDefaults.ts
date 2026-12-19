import { createHash } from 'node:crypto';

import { POSTGRES_SYSTEM_DATABASES } from '@getstrata/core/tenant/enableTenantRls';

import type { StarterFeaturePlan } from './featurePlan.ts';

const GENERATED_POSTGRES_APP_ROLE = 'strata_app';

const GENERATED_POSTGRES_APP_PASSWORD = 'dev-strata-app-change-me';

const GENERATED_POSTGRES_OPERATIONS_PASSWORD = 'dev-strata-operations-change-me';

const GENERATED_POSTGRES_SUPERUSER_PASSWORD = 'dev-postgres-change-me';

/** PostgreSQL keywords that are reserved, or reserved except as a function or type name. */
const POSTGRES_RESERVED_WORDS = new Set(
	(
		'all analyse analyze and any array as asc asymmetric authorization binary both case cast ' +
		'check collate collation column concurrently constraint create cross current_catalog ' +
		'current_date current_role current_schema current_time current_timestamp current_user ' +
		'default deferrable desc distinct do else end except false fetch for foreign freeze from ' +
		'full grant group having ilike in initially inner intersect into is isnull join lateral ' +
		'leading left like limit localtime localtimestamp natural not notnull null offset on only ' +
		'or order outer overlaps placing primary references returning right select session_user ' +
		'similar some symmetric system_user table tablesample then to trailing true union unique ' +
		'user using variadic verbose when where window with'
	).split(' '),
);

/** PostgreSQL truncates identifiers to NAMEDATALEN - 1 bytes. */
const POSTGRES_IDENTIFIER_BYTES = 63;

/**
 * The database name for a project: an identifier PostgreSQL accepts unquoted and stores as
 * written. Lowercase letters, digits and underscores; a letter first (`123app` -> `app_123app`);
 * never a reserved word (`user` -> `user_app`); at most 63 bytes, with a stable hash suffix
 * when the project name is longer. Every valid project name maps to one.
 */
function appDatabaseName(projectName: string): string {
	let name = projectName.toLowerCase().replace(/[^a-z0-9_]/g, '_');

	if (!/^[a-z]/.test(name)) {
		name = `app_${name}`;
	}

	if (POSTGRES_RESERVED_WORDS.has(name) || POSTGRES_SYSTEM_DATABASES.includes(name)) {
		name = `${name}_app`;
	}

	return name.length <= POSTGRES_IDENTIFIER_BYTES
		? name
		: `${name.slice(0, POSTGRES_IDENTIFIER_BYTES - 17)}_${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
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
