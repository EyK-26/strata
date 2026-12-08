import { describe, expect, test } from 'bun:test';

import createOrganization from '../../src/db/migrations/0001_create_organization';
import createProject from '../../src/db/migrations/0002_create_project';
import createTask from '../../src/db/migrations/0003_create_task';
import createComment from '../../src/db/migrations/0004_create_comment';
import addSoftDeletes from '../../src/db/migrations/0005_add_soft_deletes';
import createUsersAndApiTokens from '../../src/db/migrations/0006_create_users_and_api_tokens';
import extendApiTokens from '../../src/db/migrations/0007_extend_api_tokens';
import createFailedJobs from '../../src/db/migrations/0008_create_failed_jobs';
import * as migrations from '../../src/db/migrations/index';
import seedFixtureDefault from '../../src/db/seeders/0001_seed_fixture';
import seedUsersDefault from '../../src/db/seeders/0002_seed_users';
import * as seeders from '../../src/db/seeders/index';

describe('fixture database barrels', () => {
	test('migration barrel re-exports the default migration of each early fixture file', () => {
		expect(migrations).toEqual({
			createOrganizationMigration: createOrganization,
			createProjectMigration: createProject,
			createTaskMigration: createTask,
			createCommentMigration: createComment,
			addSoftDeletesMigration: addSoftDeletes,
			createUsersAndApiTokensMigration: createUsersAndApiTokens,
			extendApiTokensMigration: extendApiTokens,
			createFailedJobsMigration: createFailedJobs,
		});
		expect(migrations.createOrganizationMigration).toBe(createOrganization);
		expect(migrations.createFailedJobsMigration).toBe(createFailedJobs);
	});

	test('seeder barrel re-exports the fixture and user seeders', () => {
		expect(seeders.seedFixture).toBe(seedFixtureDefault);
		expect(seeders.seedUsers).toBe(seedUsersDefault);
		expect(Object.keys(seeders).sort()).toEqual(['seedFixture', 'seedUsers']);
	});
});
