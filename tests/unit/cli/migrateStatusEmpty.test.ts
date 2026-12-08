import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

import { restoreEnvVar } from '../../helpers/restoreEnv';

import { captureConsole } from './helpers';

const previousSchema = process.env.STRATA_SCHEMA;

beforeAll(() => {
	process.env.STRATA_SCHEMA = 'fixture';
	// A fixture tree without migration files is not reachable through the checked-in directory.
	mock.module('../../../src/db/migrations/runner', () => ({
		getMigrationStatus: async () => [],
	}));
});

afterAll(() => {
	mock.restore();
	restoreEnvVar('STRATA_SCHEMA', previousSchema);
});

describe('migrateStatusCommand without migrations', () => {
	test('reports that no migration files were found', async () => {
		const { migrateStatusCommand } = await import('../../../src/cli/commands/migrateStatus');

		const output = captureConsole();

		try {
			await migrateStatusCommand();
		} finally {
			output.restore();
		}

		expect(output.logs).toEqual(['No migration files found.']);
	});
});
