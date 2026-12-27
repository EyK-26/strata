import { test } from 'bun:test';

import { SQL } from 'bun';

import { visit } from '../visit';

const app = visit('altering');

test('a column is added', async () => {
	const url = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? '');

	url.pathname = new URL(app.environment.DATABASE_URL ?? '').pathname;

	const owner = new SQL(url.href, { max: 1 });

	await owner.unsafe('ALTER TABLE things ADD COLUMN extra int');
	await owner.close();
});
