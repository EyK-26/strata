import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Compile unsuppressed negative consumers separately from the valid generated project. */
async function verifyModelPersistenceRejections(app: string): Promise<void> {
	const cases = [
		{
			code: "table.upsert({id:'id',email:'fixture@example.test',attempts:0},['missing'],['email']);",
			diagnostic: 'TS2322',
		},
		{
			code: "table.upsert({id:'id',email:'fixture@example.test',attempts:0},['email'],['missing']);",
			diagnostic: 'TS2322',
		},
		{
			code: "table.upsert({id:'id',email:1,attempts:0},['email'],['email']);",
			diagnostic: 'TS2322',
		},
		{
			code: "table.upsert({id:'id',email:'fixture@example.test',attempts:'wrong'},['email'],['email']);",
			diagnostic: 'TS2322',
		},
		{
			code: "table.upsert({id:'id',email:'fixture@example.test',attempts:0},['email'],['email']).then(row=>row?.missing);",
			diagnostic: 'TS2339',
		},
		{ code: 'table.findById(123);', diagnostic: 'TS2345' },
		{ code: 'database.table(stock).findById(123);', diagnostic: 'TS2345' },
		{ code: 'database.table<LeadRecord,"missing">(leads);', diagnostic: 'TS2344' },
		{ code: 'Stock.find(123);', diagnostic: 'TS2345' },
		{ code: 'database.model(Lead).find(123);', diagnostic: 'TS2345' },
		{ code: 'database.repository(leads);', diagnostic: 'TS2339' },
		{ code: 'database.model(Lead).repository();', diagnostic: 'TS2339' },
		{ code: 'Lead.repository();', diagnostic: 'TS2339' },
		{
			code: 'export { BaseRepository } from "@getstrata/core/database/baseRepository";',
			diagnostic: 'TS2307',
		},
		{
			code: 'export { defineRepository } from "@getstrata/core/database/definitions";',
			diagnostic: 'TS2305',
		},
	];

	const file = join(app, 'src/model-persistence-negative.ts');

	const header =
		'import {Lead, Stock, leads, stock, type LeadRecord} from "./model-persistence.contract"; import type {DatabaseSession} from "@getstrata/core/database/session"; declare const database:DatabaseSession; const table=database.table(leads);\n';

	await writeFile(file, `${header}${cases.map((x) => x.code).join('\n')}\n`);
	try {
		const p = Bun.spawn([process.execPath, 'x', '--no-install', 'tsc', '--noEmit'], {
			cwd: app,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 60000,
		});

		const [stdout, stderr, exit] = await Promise.all([
			new Response(p.stdout).text(),
			new Response(p.stderr).text(),
			p.exited,
		]);

		const output = Bun.stripANSI(stdout + stderr);

		assert.notEqual(exit, 0, 'Invalid persistence calls unexpectedly typechecked');
		const diagnostics = [
			...output.matchAll(/src\/model-persistence-negative\.ts\((\d+),\d+\): error (TS\d+):/g),
		];

		assert.equal(diagnostics.length, cases.length, output);
		assert.equal((output.match(/error TS\d+:/g) ?? []).length, cases.length, output);
		for (const [index, item] of cases.entries()) {
			const diagnostic = diagnostics.find((x) => Number(x[1]) === index + 2);

			assert.ok(diagnostic, `Missing negative control at line ${index + 2}: ${output}`);
			assert.equal(diagnostic[2], item.diagnostic, output);
		}
	} finally {
		await rm(file, { force: true });
	}
}

export { verifyModelPersistenceRejections };
