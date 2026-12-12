import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

import { restoreEnvVar } from '../../helpers/restoreEnv';

import { captureConsole } from './helpers';

const previousSchema = process.env.STRATA_SCHEMA;

let statuses: Array<{ name: string; status: 'missing'; batch: number }> = [];

beforeAll(() => {
	process.env.STRATA_SCHEMA = 'fixture';
	// A fixture tree without migration files is not reachable through the checked-in directory.
	mock.module('../../../src/db/migrations/runner', () => ({
		getMigrationStatus: async () => statuses,
	}));
});

afterAll(() => {
	mock.restore();
	restoreEnvVar('STRATA_SCHEMA', previousSchema);
});

describe('migrateStatusCommand with inspected history', () => {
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
	test('displays applied entries whose migration files are missing', async () => {
		const { migrateStatusCommand } = await import('../../../src/cli/commands/migrateStatus');

		const output = captureConsole();

		statuses = [{ name: 'removed_file', status: 'missing', batch: 3 }];
		try {
			await migrateStatusCommand();
		} finally {
			statuses = [];
			output.restore();
		}

		expect(output.logs).toEqual(['Migration status:', '- [missing] removed_file (batch: 3)']);
	});
});
