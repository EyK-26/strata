import { expect, test } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { describeScaffoldedApps, FIELDS } from '../../helpers/scaffoldedApp';

describeScaffoldedApps('model scaffolding', (project) => {
	const { succeed, typeCheck, httpTests, follow, paste } = project;

	const testSql = async (url = '', statement = '') => {
		const sql = new SQL({ ...postgresUrlOptions(url), max: 1 });

		try {
			await sql.unsafe(statement);
		} finally {
			await sql.close();
		}
	};

	test('generators write a feature that migrates, type-checks and passes its HTTP test', async () => {
		await succeed('make:model', 'Shop', '-a', '--fields=name:string:unique,notes:text?');
		await succeed('make:model', 'Product', '-a', `--fields=${FIELDS}`);
		await succeed(
			'make:module',
			'Gadget',
			...(project.profile.frontend === 'react' ? ['--web'] : []),
			'--fields=label:string,launched:date:unique,shop:belongsTo',
		);
		await typeCheck();

		const migrated = await succeed('migrate');

		// Every starter and generated model matches the table its migration made.
		expect(migrated).not.toContain('is not in the model');
		expect(await succeed('model:check')).toContain('match their tables');
		await succeed('migrate', '--test');
		await httpTests();

		// Each workspace then has a host of its own, and the generated tests still pass.
		if (project.profile.tenancy === 'rls') {
			const path = join(project.app.directory, 'src/app.ts');

			const source = await readFile(path, 'utf8');

			const start = 'export default defineApplication({\n';

			expect(source).toContain(start);
			await writeFile(path, source.replace(start, `${start}\ttenants: { subdomains: true },\n`));
			await httpTests();
			await writeFile(path, source);
		}
	}, 120_000);

	test('a tenant foreign key the schema check rejects is explained without --verbose', async () => {
		if (project.profile.tenancy !== 'rls') {
			return;
		}

		const path = join(project.app.directory, 'src/db/migrations/0200_unpaired.ts');

		await writeFile(
			path,
			`import { defineMigration } from "#core/database/migrations/runner";

export default defineMigration({
  name: "0200_unpaired",
  up(schema) {
    schema.createTenantTable("unpaireds", (table) => {
      table.id();
      table.foreignId("parent_id").nullable().constrained("unpaireds");
    });
  },
  down(schema) {
    schema.drop("unpaireds");
  },
});
`,
		);
		const refused = await project.app.strata(['migrate'], { env: project.environment });

		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain(
			'foreign key between tenant tables must pair their tenant columns',
		);
		await rm(path);
		await testSql(project.app.env.MIGRATION_DATABASE_URL, 'DROP TABLE IF EXISTS unpaireds');
	}, 60_000);

	test('a belongsTo user migrates, type-checks and passes its HTTP test', async () => {
		await succeed('make:model', 'Task', '-a', '--fields=title:string,user:belongsTo');
		await typeCheck();
		await succeed('migrate');
		await succeed('migrate', '--test');
		await httpTests();

		// A second account reference, on a model that has one: pasted exactly as printed.
		await paste(
			await succeed('make:migration', 'add_approver_to_tasks', '--fields=approver:belongsTo:User?'),
		);
		await succeed('migrate');
		await follow(await succeed('model:sync', 'Task'));
		await typeCheck();
		await succeed('migrate', '--test');
		await httpTests();

		if (project.profile.tenancy !== 'rls') {
			return;
		}

		// An account's `tenant_id` is its home workspace; it may be a member of others.
		const sql = new SQL({ ...postgresUrlOptions(project.database.url), max: 1 });

		try {
			await sql.unsafe("INSERT INTO tenant (slug) VALUES ('home') ON CONFLICT DO NOTHING");
			await sql.unsafe(`WITH guest AS (
  INSERT INTO users (id, name, email, email_lookup, password, tenant_id)
  SELECT 900001, 'Guest', 'guest@example.test', 'guest-lookup', 'x', id FROM tenant WHERE slug = 'home'
  RETURNING id
)
INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
SELECT 1, id, 'member', 'active' FROM guest`);
		} finally {
			await sql.close();
		}

		const path = join(project.app.directory, 'tests/feature/TaskResource.test.ts');

		const generated = await readFile(path, 'utf8');

		// An account of the other workspace only, and one suspended here.
		const outsiders = new SQL({ ...postgresUrlOptions(project.database.url), max: 1 });

		try {
			await outsiders.unsafe(`INSERT INTO users (id, name, email, email_lookup, password, tenant_id)
SELECT v.id, 'Outsider', v.id || '@example.test', 'lookup-' || v.id, 'x', t.id
FROM (VALUES (900002), (900003)) v(id), tenant t WHERE t.slug = 'home'`);
			await outsiders.unsafe(
				"INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (1, 900003, 'member', 'suspended')",
			);
		} finally {
			await outsiders.close();
		}

		// Another account, a suspended member and no account at all answer alike.
		await writeFile(
			path,
			generated.replace(
				'const created = await client.postJson(path, values);',
				`const refusals = [];

      for (const user_id of [900002, 900003, 999999]) {
        const refused = await client.postJson(path, { ...values, user_id });

        expect(refused.status).toBe(422);
        refusals.push(await refused.text());
      }

      expect(refusals[0]).toContain('{"user_id":["The selected value does not exist."]}');
      expect(new Set(refusals).size).toBe(1);

      const created = await client.postJson(path, values);`,
			),
		);
		await httpTests();
		await writeFile(path, generated.replaceAll('user_id: id,', 'user_id: 900001,'));
		await httpTests();
		await writeFile(path, generated);
	}, 120_000);

	test('defaults, explicit targets and a self reference work end to end', async () => {
		const category = await succeed(
			'make:model',
			'Category',
			'-a',
			'--fields=title:string,parent:belongsTo:Category?',
		);

		const article = await succeed(
			'make:model',
			'Article',
			'-a',
			"--fields=author:belongsTo:User,stock:integer=3,active:boolean=false,status:string=it's:new,price:decimal=9.5,meta:json={},day:date=2026-02-01,seen:timestamp=2026-01-02T03:04:05Z",
		);

		for (const printed of [category, article]) {
			await paste(printed);
		}

		await typeCheck();
		await succeed('migrate');
		await succeed('migrate', '--test');

		// A create that leaves out every column with a default reads back what the database set.
		const path = join(project.app.directory, 'tests/feature/ArticleResource.test.ts');

		const generated = await readFile(path, 'utf8');

		await writeFile(
			path,
			generated.replace(
				'const created = await client.postJson(path, values);',
				`const bare = await client.postJson(path, { author_id: values.author_id });
      const stored = (await bare.json()) as { id: number };

      expect(bare.status).toBe(201);
      expect(stored).toMatchObject({
        stock: 3,
        active: false,
        status: "it's:new",
        price: "9.500000",
        meta: {},
        day: "2026-02-01",
        seen: "2026-01-02T03:04:05.000Z",
      });
      await (await client.deleteJson(path + "/" + stored.id, undefined, { headers: { "If-Match": "*" } })).text();

      const created = await client.postJson(path, values);`,
			),
		);
		await httpTests();
		await writeFile(path, generated);

		// A relation a migration adds comes with both of its sides, itself included.
		for (const [migration, field, model] of [
			['add_copy_to_categories', 'copy_of:belongsTo:Category?', 'Category'],
			['add_category_to_articles', 'category:belongsTo?', 'Article'],
		] as const) {
			await paste(await succeed('make:migration', migration, `--fields=${field}`));
			await succeed('migrate');
			await follow(await succeed('model:sync', model));
		}

		await typeCheck();
	}, 120_000);

	test('a reference to a string, uuid or bigint key migrates, checks and passes', async () => {
		const rls = project.profile.tenancy === 'rls';

		const migrations = join(project.app.directory, 'src/db/migrations');

		/** A parent written by hand, shared by every workspace. */
		const handWritten = async (name: string, column: string) => {
			const table = `${name.toLowerCase()}s`;

			await writeFile(
				join(project.app.directory, `src/models/${name}.ts`),
				`import { defineModel, field } from "#core/database/model";

export class ${name} extends defineModel({
  table: "${table}",
  fields: { id: field.string(), name: field.string() },
}) {
  static $fillable = [] as const;
  static $timestamps = false;
}
`,
			);
			await writeFile(
				join(migrations, `0100_${table}.ts`),
				`import { defineMigration } from "#core/database/migrations/runner";

export default defineMigration({
  name: "0100_${table}",
  async up(_schema, db) {
    await db.unsafe("CREATE TABLE ${table} (id ${column} PRIMARY KEY, name TEXT NOT NULL)");
    ${rls ? `await db.unsafe("GRANT SELECT, INSERT, DELETE ON ${table} TO ${project.app.roles.runtime}");` : ''}
  },
  async down(schema) {
    schema.drop("${table}");
  },
});
`,
			);
		};

		await handWritten('Token', 'UUID DEFAULT gen_random_uuid()');
		await handWritten('Ledger', 'BIGSERIAL');
		await succeed('make:model', 'Country', '--primary-key=code', '--key-type=string', '-m', '-f');

		if (rls) {
			const grants = join(project.app.directory, 'src/db/runtimeGrants.ts');

			await writeFile(
				grants,
				(await readFile(grants, 'utf8')).replace(
					'runtimeGrants: PostgresRuntimeGrants = {',
					`runtimeGrants: PostgresRuntimeGrants = {
  countries: { privileges: ["SELECT", "INSERT", "DELETE"], shared: true },
  tokens: { privileges: ["SELECT", "INSERT", "DELETE"], shared: true },
  ledgers: { privileges: ["SELECT", "INSERT", "DELETE"], shared: true },`,
				),
			);
		}

		await succeed(
			'make:model',
			'Address',
			'-a',
			'--fields=country:belongsTo,token:belongsTo,ledger:belongsTo',
		);
		await typeCheck();
		await succeed('migrate');
		await succeed('model:check');
		await succeed('migrate', '--test');
		await httpTests();
	}, 120_000);
});
