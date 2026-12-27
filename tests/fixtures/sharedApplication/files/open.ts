import { test } from 'bun:test';

import { SQL } from 'bun';

import { visit } from '../visit';

const app = visit('open');

test('a transaction stays open', async () => {
	const sql = new SQL(app.environment.DATABASE_URL ?? '', { max: 1 });

	await sql.unsafe('BEGIN');
	await sql.unsafe('SELECT * FROM things');
});
