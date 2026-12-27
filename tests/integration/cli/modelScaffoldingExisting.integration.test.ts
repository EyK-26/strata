import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describeScaffoldedApps } from '../../helpers/scaffoldedApp';

describeScaffoldedApps('a resource of a model that exists', (project) => {
	const { succeed, typeCheck, httpTests } = project;

	const file = (path: string) => join(project.app.directory, path);

	const web = () => (project.profile.frontend === 'react' ? ['--web'] : []);

	test('make:resource --crud reads a model and writes neither it nor a migration', async () => {
		await succeed(
			'make:model',
			'Depot',
			'-m',
			'-f',
			'--fields=name:string:unique,size:enum(small,large),price:decimal(8,2),stock:integer=3,opens:date?,note:text?,user:belongsTo',
		);
		await succeed('make:model', 'Bin', '-m', '--fields=label:string,depot:belongsTo');

		const rls = project.profile.tenancy === 'rls';

		await writeFile(
			file('src/db/migrations/99990101000000_create_ledgers.ts'),
			`import { defineMigration } from "#core/database/migrations/runner";

export default defineMigration({
  name: "99990101000000_create_ledgers",
  up(schema) {
    schema.${rls ? 'createTenantTable' : 'create'}("ledgers", (table) => {
      table.id();
      table.string("code", 8).unique();
      table.string("title");
      table.string("state").default("open");
      table.timestamp("deleted_at").nullable();
    });
    // What the schema builder does not write: an application may have such a table all the same.
    schema.raw(\`ALTER TABLE ledgers
      ADD COLUMN zone varchar(5) NOT NULL,
      ADD COLUMN rank smallint NOT NULL UNIQUE,
      ADD COLUMN opens time NOT NULL DEFAULT '09:00',
      ADD COLUMN ip inet NOT NULL DEFAULT '127.0.0.1',
      ADD COLUMN heading text GENERATED ALWAYS AS (upper(title)) STORED,
      ADD UNIQUE (title, zone)\`);
  },
  down(schema) {
    schema.drop("ledgers");
  },
});
`,
		);
		await succeed('migrate');
		await succeed('migrate', '--test');
		await succeed('make:model', 'Ledger', '--from-table', 'ledgers');

		const ledger = file('src/models/Ledger.ts');

		const empty = await project.app.strata(['make:resource', 'Ledger', '--crud'], {
			env: project.environment,
		});

		expect(empty.code).toBe(1);
		expect(empty.stderr).toContain('list it in static $fillable');

		const given = await project.app.strata(
			['make:resource', 'Ledger', '--crud', '--fields=a:string'],
			{
				env: project.environment,
			},
		);

		expect(given.code).toBe(1);
		expect(given.stderr).toContain('make:migration');
		expect(given.stderr).toContain('model:sync Ledger');

		await writeFile(
			ledger,
			(await readFile(ledger, 'utf8')).replace(
				'static $fillable = []',
				'static $fillable = ["code", "title", "zone", "rank"]',
			),
		);

		const authored = await readFile(ledger, 'utf8');

		const depot = await readFile(file('src/models/Depot.ts'), 'utf8');

		const written = await succeed('make:resource', 'Depot', '--crud', ...web());

		expect(written).not.toContain('Created model');
		expect(written).not.toContain('Created migration');
		await succeed('make:resource', 'Bin', '--crud', ...web());
		await succeed('make:resource', 'Ledger', '--crud', ...web());
		expect(await readFile(file('src/models/Depot.ts'), 'utf8')).toBe(depot);
		expect(await readFile(ledger, 'utf8')).toBe(authored);
		// The seeder leaves to PostgreSQL what it computes and the defaults it has no value for.
		await succeed('db:seed', 'LedgerSeeder');

		// What the model keeps from requests stays out of them.
		const request = await readFile(file('src/http/requests/StoreLedgerRequest.ts'), 'utf8');

		expect(request).not.toContain('state:');
		expect(request).toContain('maxLength(8)');
		expect(request).toContain(
			'rank: [rule.required(), rule.integer({ minimum: -32_768, maximum: 32_767 })]',
		);
		// Unique only together with another column, which no rule of one field can check.
		expect(request).not.toContain('title: unique(');
		expect(await readFile(file('src/http/resources/LedgerResource.ts'), 'utf8')).toContain(
			'state:',
		);
		expect(await readFile(file('src/http/requests/StoreDepotRequest.ts'), 'utf8')).not.toContain(
			'user_id',
		);

		await typeCheck();

		// The bundler of the pages resolves the framework through the app's tsconfig alone.
		const tsconfig = file('tsconfig.json');

		const config = JSON.parse(await readFile(tsconfig, 'utf8'));

		config.compilerOptions.paths = JSON.parse(
			await readFile(project.app.tsconfig, 'utf8'),
		).compilerOptions.paths;
		await writeFile(tsconfig, JSON.stringify(config));
		// The factory writes rows its table takes: PostgreSQL fills what it has no value for.
		await writeFile(
			file('tests/feature/LedgerFactory.test.ts'),
			`import { expect, test } from "bun:test";
import { useApplication } from "@getstrata/framework/testing";
import { createLedgerFactory } from "../../src/db/factories/LedgerFactory.ts";

const app = useApplication();

test("the factory creates records", async () => {
  const record = await app.run(() => createLedgerFactory(${rls ? '1' : ''}).create()${rls ? ', { workspace: 1 }' : ''});

  expect(record.id).toBeGreaterThan(0);
});
`,
		);
		await typeCheck();
		await httpTests();
	}, 120_000);
});
