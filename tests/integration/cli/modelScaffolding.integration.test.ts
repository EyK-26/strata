import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { createGeneratedCliApp } from '../../helpers/generatedCliApp';
import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';

const FIELDS = [
	'name:string',
	'price:decimal',
	'active:boolean',
	'published_at:timestamp?',
	'sku:string:unique',
	'qty:integer:index',
	'ratio:float?',
	'born:date?',
	'day:date:unique',
	'ref:uuid',
	'meta:json?',
	'extra:json',
	'blob:binary?',
	'summary:text',
	'shop:belongsTo',
].join(',');

const PROFILES = [
	{ frontend: 'react', tenancy: 'rls' },
	{ frontend: 'api', tenancy: 'none' },
] as const;

for (const profile of PROFILES) {
	describe(`model scaffolding in a generated ${profile.frontend} app, tenancy ${profile.tenancy}`, () => {
		let app: Awaited<ReturnType<typeof createGeneratedCliApp>>;

		let testDatabase: Awaited<ReturnType<typeof createIsolatedPostgres>>;

		let testEnvironment: Record<string, string>;

		beforeAll(async () => {
			app = await createGeneratedCliApp(profile);
			testDatabase = await createIsolatedPostgres('model_scaffold');

			// The application's own logins, on the test database.
			const login = (base = '') => {
				const url = new URL(testDatabase.url);

				const { username, password } = new URL(base);

				url.username = username;
				url.password = password;

				return url.href;
			};

			testEnvironment = {
				TEST_DATABASE_URL: login(app.env.DATABASE_URL),
				TEST_MIGRATION_DATABASE_URL: testDatabase.url,
				// A redis queue would need a second Redis, on TEST_REDIS_URL.
				QUEUE_DRIVER: 'sync',
				...(profile.tenancy === 'rls'
					? { TEST_OPERATIONS_DATABASE_URL: login(app.env.OPERATIONS_DATABASE_URL) }
					: {}),
			};
			await installDependencies();
		}, 120_000);

		/**
		 * The application's third-party packages, beside it where its own imports resolve them;
		 * `@getstrata/*` stays mapped to this repository's sources.
		 */
		const installDependencies = async () => {
			const manifest = JSON.parse(await readFile(join(app.directory, 'package.json'), 'utf8'));

			const dependencies = Object.entries({
				...manifest.dependencies,
				...manifest.devDependencies,
			}).filter(([name]) => !name.startsWith('@getstrata/'));

			const parent = dirname(app.directory);

			await writeFile(
				join(parent, 'package.json'),
				JSON.stringify({ private: true, dependencies: Object.fromEntries(dependencies) }),
			);
			expect(await spawn([process.execPath, 'install', '--prefer-offline'], parent)).toMatchObject({
				code: 0,
			});

			// The framework sources bring the repository's React; a page renders with one copy only.
			for (const name of profile.frontend === 'react' ? ['react', 'react-dom'] : []) {
				const installed = join(parent, 'node_modules', name);

				await rm(installed, { recursive: true, force: true });
				await symlink(resolve(import.meta.dir, '../../../node_modules', name), installed);
			}
		};

		afterAll(async () => {
			// Drop the test database first: the application's logins hold grants in it.
			await testDatabase?.drop();
			await app?.close();
		}, 60_000);

		const succeed = async (...args: string[]) => {
			const result = await app.strata(args, { env: testEnvironment });

			expect(result, `strata ${args.join(' ')}\n${result.stderr}`).toMatchObject({ code: 0 });

			return result.stdout;
		};

		const spawn = async (command: string[], cwd = app.directory) => {
			const child = Bun.spawn(command, {
				cwd,
				env: { ...app.env, ...testEnvironment },
				stdout: 'pipe',
				stderr: 'pipe',
			});

			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);

			return { code, output: stdout + stderr };
		};

		/** `bun run check`, against the framework sources. */
		const typeCheck = async () => {
			const config = join(dirname(app.directory), 'check-tsconfig.json');

			// The framework's own language level: its sources are part of this program.
			const { compilerOptions } = JSON.parse(await readFile(app.tsconfig, 'utf8'));

			await writeFile(
				config,
				JSON.stringify({
					extends: './app/tsconfig.json',
					compilerOptions: { paths: compilerOptions.paths, lib: compilerOptions.lib },
				}),
			);

			const checked = await spawn(
				[join(dirname(app.directory), 'node_modules/.bin/tsc'), '--noEmit', '-p', config],
				dirname(app.directory),
			);

			expect(checked).toEqual({ code: 0, output: '' });
		};

		const httpTests = async (path = 'tests/feature') => {
			const result = await spawn([
				process.execPath,
				'--no-env-file',
				`--tsconfig-override=${app.tsconfig}`,
				'test',
				path,
			]);

			expect(result.code, result.output).toBe(0);
			expect(result.output).toContain('0 fail');
			expect(result.output).not.toContain('skip');
		};

		/** Paste each printed line where its heading says, as a developer would. */
		const follow = async (printed: string) => {
			const anchors: Record<string, RegExp> = {
				'in static $fillable': /static \$fillable = \[/,
				'in the class body': /\}\) \{/,
				'in the object databaseRules() returns': /databaseRules\([^)]*\)[^{]*\{\s*return \{/,
				'in the rules': /FormRequest\.rules\(\{/,
				'in the definition': /const definition = \(\) => \(\{/,
				'in the values passed to create()': /\.create\(\s*\{\},\s*\{/,
				'in the resource': /defineJsonResource<\w+>\(\)\(\{/,
				'in const values': /const values = \{/,
				'in const changes': /const changes = \{/,
			};

			const sections = [
				...printed.matchAll(/^ {2}(\S+), (in (?!place)[^\n]+):\n((?: {4}.*\n?)+)/gm),
			];

			expect(sections.length).toBeGreaterThanOrEqual(7);
			const originals = new Map<string, string>();

			for (const [, file = '', heading = '', lines = ''] of printed.matchAll(
				/^ {2}(\S+), in place of type (\w+):\n {4}(.+)$/gm,
			)) {
				const path = join(app.directory, file);

				const source = await readFile(path, 'utf8');

				originals.set(path, source);
				await writeFile(
					path,
					source.replace(new RegExp(`type ${heading} =[\\s\\S]*?;\n\n`), `${lines}\n\n`),
				);
			}

			for (const [, file = '', heading = '', lines = ''] of sections) {
				const path = join(app.directory, file);

				let source = await readFile(path, 'utf8');

				if (!originals.has(path)) {
					originals.set(path, source);
				}

				const [, names, module] = /\(import (.+) from "([^"]+)"\)/.exec(heading) ?? [];

				const anchor = anchors[heading.replace(/ \(import .*/, '')];

				const at = anchor?.exec(source);

				expect(at, `${file}: ${heading}`).toBeTruthy();
				const end = (at?.index ?? 0) + (at?.[0].length ?? 0);

				source = `${source.slice(0, end)}\n${lines}${source.slice(end)}`;

				// Exactly as printed: a name the file imports already would not compile.
				if (names) {
					source = `import { ${names} } from "${module}";\n${source}`;
				}

				await writeFile(path, source);
			}

			/** Take the pasted lines out again. */
			return async () => {
				for (const [path, source] of originals) {
					await writeFile(path, source);
				}
			};
		};

		// The printed methods, pasted into the models as written.
		const paste = async (printed: string) => {
			for (const [, file = '', lines = ''] of printed.matchAll(/add to (\S+):\n((?: {2}.*\n)+)/g)) {
				const path = join(app.directory, file);

				const source = await readFile(path, 'utf8');

				// Exactly as printed, imports included.
				const printedImports = lines
					.split('\n')
					.filter((line) => line.trim().startsWith('import '));

				const method = lines.split('\n').find((line) => line.includes('return this.'));

				const header = printedImports.map((line) => line.trim()).join('\n');

				await writeFile(
					path,
					`${header}\n${source.replace(/(?:\{\}|\n\})\n$/, (end) => `${end === '{}\n' ? '{' : ''}\n${method}\n}\n`)}`,
				);
			}
		};

		const testSql = async (url = '', statement = '') => {
			const sql = new SQL({ ...postgresUrlOptions(url), max: 1 });

			try {
				await sql.unsafe(statement);
			} finally {
				await sql.close();
			}
		};

		const migration = async (suffix: string) => {
			const directory = join(app.directory, 'src/db/migrations');

			const [file] = (await readdir(directory)).filter((name) => name.endsWith(`${suffix}.ts`));

			return readFile(join(directory, file ?? ''), 'utf8');
		};

		const model = () => readFile(join(app.directory, 'src/models/Product.ts'), 'utf8');

		test('generators write a feature that migrates, type-checks and passes its HTTP test', async () => {
			await succeed('make:model', 'Shop', '-a', '--fields=name:string:unique,notes:text?');
			await succeed('make:model', 'Product', '-a', `--fields=${FIELDS}`);
			await succeed(
				'make:module',
				'Gadget',
				...(profile.frontend === 'react' ? ['--web'] : []),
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
			if (profile.tenancy === 'rls') {
				const path = join(app.directory, 'src/app.ts');

				const source = await readFile(path, 'utf8');

				const start = 'export default defineApplication({\n';

				expect(source).toContain(start);
				await writeFile(path, source.replace(start, `${start}\ttenants: { subdomains: true },\n`));
				await httpTests();
				await writeFile(path, source);
			}
		}, 120_000);

		test('a tenant foreign key the schema check rejects is explained without --verbose', async () => {
			if (profile.tenancy !== 'rls') {
				return;
			}

			const path = join(app.directory, 'src/db/migrations/0200_unpaired.ts');

			await writeFile(
				path,
				`import { defineMigration } from "#core/database/migrations/runner";

export default defineMigration({
  name: "0200_unpaired",
  up(schema) {
    schema.createTenantTable("unpaireds", (table) => {
      table.id();
      table.foreignId("parent_id", "integer").nullable().constrained("unpaireds");
    });
  },
  down(schema) {
    schema.drop("unpaireds");
  },
});
`,
			);
			const refused = await app.strata(['migrate'], { env: testEnvironment });

			expect(refused.code).toBe(1);
			expect(refused.stderr).toContain(
				'foreign key between tenant tables must pair their tenant columns',
			);
			await rm(path);
			await testSql(app.env.MIGRATION_DATABASE_URL, 'DROP TABLE IF EXISTS unpaireds');
		}, 60_000);

		test('a belongsTo user migrates, type-checks and passes its HTTP test', async () => {
			await succeed('make:model', 'Task', '-a', '--fields=title:string,user:belongsTo');
			await typeCheck();
			await succeed('migrate');
			await succeed('migrate', '--test');
			await httpTests();

			// A second account reference, on a model that has one: pasted exactly as printed.
			await paste(
				await succeed(
					'make:migration',
					'add_approver_to_tasks',
					'--fields=approver:belongsTo:User?',
				),
			);
			await succeed('migrate');
			await follow(await succeed('model:sync', 'Task'));
			await typeCheck();
			await succeed('migrate', '--test');
			await httpTests();

			if (profile.tenancy !== 'rls') {
				return;
			}

			// An account's `tenant_id` is its home workspace; it may be a member of others.
			const sql = new SQL({ ...postgresUrlOptions(testDatabase.url), max: 1 });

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

			const path = join(app.directory, 'tests/feature/TaskResource.test.ts');

			const generated = await readFile(path, 'utf8');

			// An account of the other workspace only, and one suspended here.
			const outsiders = new SQL({ ...postgresUrlOptions(testDatabase.url), max: 1 });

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
			const path = join(app.directory, 'tests/feature/ArticleResource.test.ts');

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
			const rls = profile.tenancy === 'rls';

			const migrations = join(app.directory, 'src/db/migrations');

			/** A parent written by hand, shared by every workspace. */
			const handWritten = async (name: string, column: string) => {
				const table = `${name.toLowerCase()}s`;

				await writeFile(
					join(app.directory, `src/models/${name}.ts`),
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
    ${rls ? `await db.unsafe("GRANT SELECT, INSERT, DELETE ON ${table} TO ${app.roles.runtime}");` : ''}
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
				const grants = join(app.directory, 'src/db/runtimeGrants.ts');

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

		test('an encrypted field migrates, checks and passes its HTTP test', async () => {
			await succeed(
				'make:model',
				'Guest',
				'-a',
				'--fields=passport:encrypted:unique,note:encrypted?',
			);
			await typeCheck();
			await succeed('migrate');
			expect(await succeed('model:check')).toContain('match their tables');
			await succeed('migrate', '--test');
			await httpTests();
		}, 120_000);

		test('a json field takes every JSON value but null, on create and update', async () => {
			await succeed('make:model', 'Note', '-a', '--fields=data:json');
			await succeed('migrate');
			await succeed('migrate', '--test');
			const path = join(app.directory, 'tests/feature/NoteResource.test.ts');

			const generated = await readFile(path, 'utf8');

			for (const [created, updated] of [
				['[]', '""'],
				['""', '0'],
				['{}', 'false'],
				['false', '[1, "a"]'],
				['0', '{}'],
			]) {
				await writeFile(
					path,
					generated
						.replace('data: { source: "test" }', `data: ${created}`)
						.replace('data: { source: "update" }', `data: ${updated}`),
				);
				await httpTests();
			}

			await writeFile(path, generated);
		}, 120_000);

		test('a decimal or date the column cannot hold is refused by the request', async () => {
			const path = join(app.directory, 'tests/feature/ProductResource.test.ts');

			const generated = await readFile(path, 'utf8');

			// The largest value NUMERIC(20, 6) takes, then the first it does not.
			await writeFile(
				path,
				generated
					.replace(
						'const created = await client.postJson(path, values);',
						`for (const refused of [
        { price: "100000000000000" },
        { price: "1.0000001" },
        { published_at: "0000-01-01T00:00:00Z" },
      ]) {
        expect((await client.postJson(path, { ...values, ...refused })).status).toBe(422);
      }

      const created = await client.postJson(path, values);`,
					)
					.replace('price: "19.990000",', 'price: "99999999999999.999999",'),
			);
			await httpTests();
			await writeFile(path, generated);
		}, 60_000);

		test('the checklist model:sync prints exposes added columns as written', async () => {
			await succeed('make:model', 'Depot', '-a', '--fields=name:string:unique');
			await succeed('migrate');
			await succeed(
				'make:migration',
				'add_stock_to_depots',
				'--fields=stock:integer=0,opened:date?,code:string?:unique,price:decimal=1.5',
			);
			await succeed('migrate');

			await writeFile(
				join(app.directory, 'src/db/migrations/99990101000000_doubled.ts'),
				`import { defineMigration } from "#core/database/migrations/runner";

export default defineMigration({
  name: "99990101000000_doubled",
  async up(_schema, db) {
    await db.unsafe("ALTER TABLE depots ADD COLUMN doubled INTEGER GENERATED ALWAYS AS (stock * 2) STORED");
    await db.unsafe("CREATE TYPE depot_mood AS ENUM ('calm', 'busy')");
    await db.unsafe("ALTER TABLE depots ADD COLUMN zone CHAR(3) NOT NULL DEFAULT 'abc', ADD COLUMN mood depot_mood NOT NULL DEFAULT 'calm', ADD COLUMN opens TIME NOT NULL DEFAULT '08:00', ADD COLUMN bays SMALLINT NOT NULL DEFAULT 1, ADD COLUMN ratio NUMERIC(3,2) NOT NULL DEFAULT 0, ADD COLUMN share NUMERIC(2,2) NOT NULL DEFAULT 0, ADD COLUMN host INET NOT NULL DEFAULT '192.0.2.9', ADD COLUMN short VARCHAR(2) NOT NULL DEFAULT 'a'");
  },
  async down(_schema, db) {
    await db.unsafe("ALTER TABLE depots DROP COLUMN doubled, DROP COLUMN zone, DROP COLUMN mood, DROP COLUMN opens, DROP COLUMN bays, DROP COLUMN ratio, DROP COLUMN share, DROP COLUMN host, DROP COLUMN short");
    await db.unsafe("DROP TYPE depot_mood");
  },
});
`,
			);
			await succeed('migrate');

			const checklist = await succeed('model:sync', 'Depot');

			await follow(checklist);
			await typeCheck();

			// What the checklist says about formatting holds for the files pasted into.
			const pasted = [...checklist.matchAll(/^ {2}(\S+\.ts), in /gm)].map(([, file = '']) => file);

			for (const flags of [[], ['--check']]) {
				const formatted = Bun.spawnSync([process.execPath, 'fmt', ...flags, ...pasted], {
					cwd: app.directory,
				});

				expect(formatted.exitCode).toBe(0);
			}

			await succeed('migrate', '--test');
			await httpTests();

			// A required reference has no key to print: the lines still compile, and say so.
			const depot = join(app.directory, 'src/models/Depot.ts');

			const synced = await readFile(depot, 'utf8');

			await succeed('make:migration', 'add_shop_to_depots', '--fields=shop:belongsTo');
			await succeed('migrate');

			const printed = await succeed('model:sync', 'Depot');

			expect(printed).toContain('shop_id: 1, // TODO: the key of a shops record');
			const undo = await follow(printed);

			await typeCheck();
			await undo();
			await succeed('migrate:rollback');
			await writeFile(depot, synced);
			await rm(
				join(
					app.directory,
					'src/db/migrations',
					(await readdir(join(app.directory, 'src/db/migrations'))).find((name) =>
						name.endsWith('_add_shop_to_depots.ts'),
					) ?? '',
				),
			);
		}, 120_000);

		test('a migration that adds a column is reported, synced and reversible', async () => {
			await succeed('make:migration', 'add_stock_to_products', '--fields=stock:integer?');
			const before = await model();

			expect(await succeed('migrate')).toContain(
				'Product: column stock is not in the model; run bun strata model:sync Product',
			);
			const drifted = await app.strata(['model:check', '--json']);

			expect(drifted.code).toBe(1);
			expect(JSON.parse(drifted.stdout)).toMatchObject({
				ok: false,
				findings: [
					{
						model: 'Product',
						field: 'stock',
						problem: 'missing-field',
						file: 'src/models/Product.ts',
					},
				],
			});
			expect((await app.strata(['doctor'])).stdout).toContain('model-drift');

			expect(await succeed('model:sync', 'Product', '--dry-run')).toContain(
				'+     stock: field.nullable(field.number()),',
			);
			expect(await model()).toBe(before);

			const synced = await succeed('model:sync', 'Product');

			expect(synced).toContain('static $fillable is unchanged');
			expect(await model()).toBe(
				before.replace(
					'    updated_at: field.timestamp(),\n',
					'    updated_at: field.timestamp(),\n    stock: field.nullable(field.number()),\n',
				),
			);
			await succeed('model:check');
			// The factory no longer type-checks until the printed lines are in place.
			const unfollow = await follow(synced);

			await typeCheck();
			await succeed('migrate', '--test');
			await httpTests();
			// Including the model, whose fields the sync already rewrote.
			await unfollow();

			await succeed('migrate:rollback');
			const dropped = await app.strata(['model:check', 'Product']);

			expect(dropped.stdout).toContain('field stock has no column in products');
			await succeed('model:sync', 'Product');
			expect(await model()).toBe(before);
		}, 120_000);

		test('a column still listed in $fillable is not removed from the fields', async () => {
			await succeed('make:migration', 'remove_qty_from_products', '--fields=qty:integer');
			expect(await migration('_remove_qty_from_products')).toContain('table.dropColumn("qty")');
			await succeed('migrate');
			const before = await model();

			const refused = await app.strata(['model:sync', 'Product']);

			expect(refused.code).toBe(1);
			expect(refused.stdout).toContain('remove qty from $fillable first');
			expect(await model()).toBe(before);
			await succeed('migrate:rollback');
			await succeed('model:check');
		}, 60_000);

		test('a model over a view is compared by its columns', async () => {
			const change = async (statements: string) => {
				const sql = new Bun.SQL(app.env.MIGRATION_DATABASE_URL ?? '');

				try {
					await sql.unsafe(statements);
				} finally {
					await sql.close();
				}
			};

			await change(`ALTER TABLE shops RENAME TO shop_rows;
CREATE VIEW shops WITH (security_invoker = true) AS SELECT * FROM shop_rows;
GRANT SELECT ON shops TO ${app.roles.runtime}`);
			try {
				// PostgreSQL knows no nullability for a view column, so none is reported.
				expect(await succeed('model:check', 'Shop')).toContain('match their tables');
				await change(`CREATE OR REPLACE VIEW shops WITH (security_invoker = true)
AS SELECT *, 1 AS extra FROM shop_rows`);
				const drifted = await app.strata(['model:check', 'Shop']);

				expect(drifted.stdout).toContain('column extra is not in the model');
				expect((await app.strata(['doctor'])).stdout).toMatch(/warning\s+model-drift/);
			} finally {
				await change('DROP VIEW shops; ALTER TABLE shop_rows RENAME TO shops');
			}
		}, 60_000);

		test('--from-table writes the model of an existing table and leaves out what it cannot', async () => {
			await succeed('make:migration', 'create_legacy_things_table');
			const sql = new Bun.SQL(app.env.MIGRATION_DATABASE_URL ?? '');

			try {
				await sql.unsafe(
					`CREATE TYPE mood AS ENUM ('calm');
CREATE TABLE archive_records (code uuid PRIMARY KEY, amount numeric(10,2) NOT NULL, total bigint, feel mood,
 tags text[], deleted_at timestamptz);
${
	profile.tenancy === 'rls'
		? `ALTER TABLE archive_records ENABLE ROW LEVEL SECURITY; ALTER TABLE archive_records FORCE ROW LEVEL SECURITY;`
		: ''
}
GRANT SELECT ON archive_records TO ${app.roles.runtime}`,
				);
			} finally {
				await sql.close();
			}

			const created = await succeed(
				'make:model',
				'ArchiveRecord',
				'--from-table',
				'archive_records',
			);

			expect(created).toContain('Not declared: column "tags" (text[])');
			const source = await readFile(join(app.directory, 'src/models/ArchiveRecord.ts'), 'utf8');

			for (const line of [
				'primaryKey: "code",',
				'amount: field.string(),',
				'total: field.nullable(field.string()),',
				'feel: field.nullable(field.string()),',
				'// column "tags" (text[]) has no model field for its type; not declared.',
				'softDeletes: true,',
				'static $fillable = [] as const;',
				'static $timestamps = false;',
			]) {
				expect(source).toContain(line);
			}

			await typeCheck();
			const missing = await app.strata(['make:model', 'Ghost', '--from-table', 'ghosts']);

			expect(missing.code).toBe(1);
			expect(missing.stderr).toContain('does not exist');

			const shown = JSON.parse(await succeed('model:show', 'Product', '--json'));

			expect(shown).toMatchObject({
				table: 'products',
				timestamps: true,
				softDeletes: false,
				tenancy: {
					application: profile.tenancy,
					column: profile.tenancy === 'rls' ? 'tenant_id' : null,
				},
				relations: [{ name: 'shop', kind: 'belongsTo', model: 'Shop', foreignKey: 'shop_id' }],
			});
		}, 60_000);

		test('--allow opens a resource and a module to users or to owners, tests included', async () => {
			const web = profile.frontend === 'react' ? ['--web'] : ['--crud'];

			await succeed('make:resource', 'Leaflet', ...web, '--fields=title:string', '--allow=users');
			await succeed(
				'make:resource',
				'Diary',
				...web,
				'--fields=title:string,user:belongsTo',
				'--allow=owner',
			);
			// Under a parent only its owner may view.
			const nested = ['--crud', '--parent=Diary'];

			await succeed('make:resource', 'Entry', ...nested, '--fields=body:text');
			await succeed(
				'make:resource',
				'Stamp',
				...nested,
				'--fields=body:text,user:belongsTo',
				'--allow=owner',
			);
			// Under a parent that may have no owner, and under one only administrators may view.
			await succeed(
				'make:resource',
				'Sketch',
				'--crud',
				'--fields=title:string,user:belongsTo:User?',
				'--allow=owner',
			);
			await succeed(
				'make:resource',
				'Stroke',
				'--crud',
				'--parent=Sketch',
				'--fields=body:text',
				'--allow=users',
			);
			await succeed('make:resource', 'Shelf', '--crud', '--fields=title:string');
			await succeed(
				'make:resource',
				'Slot',
				'--crud',
				'--parent=Shelf',
				'--fields=body:text,user:belongsTo',
				'--allow=owner',
			);
			await succeed(
				'make:module',
				'Locker',
				...(profile.frontend === 'react' ? ['--web'] : []),
				'--fields=label:string,user:belongsTo',
				'--allow=owner',
			);
			await typeCheck();
			await succeed('migrate');
			await succeed('migrate', '--test');
			// The pages hydrate, and the bundler resolves the framework through the app's tsconfig alone.
			const tsconfig = join(app.directory, 'tsconfig.json');

			const original = await readFile(tsconfig, 'utf8');

			const { compilerOptions } = JSON.parse(await readFile(app.tsconfig, 'utf8'));

			const config = JSON.parse(original);

			config.compilerOptions.paths = compilerOptions.paths;
			await writeFile(tsconfig, JSON.stringify(config));

			try {
				await httpTests('tests/feature/LeafletResource.test.ts');
				await httpTests('tests/feature/DiaryResource.test.ts');
				await httpTests('tests/feature/EntryResource.test.ts');
				await httpTests('tests/feature/StampResource.test.ts');
				await httpTests('tests/feature/StrokeResource.test.ts');
				await httpTests('tests/feature/SlotResource.test.ts');
				await httpTests('tests/feature/LockerModule.test.ts');
			} finally {
				await writeFile(tsconfig, original);
			}

			const ownerless = await app.strata(['make:resource', 'Orphan', '--crud', '--allow=owner'], {
				env: testEnvironment,
			});

			expect(ownerless.code).toBe(1);
			expect(ownerless.stderr).toContain('add user:belongsTo:User to --fields');
		}, 180_000);

		test('--web writes forms for every field type, required, nullable and defaulted', async () => {
			if (profile.frontend !== 'react') {
				return;
			}

			const types = 'string text integer float decimal boolean uuid date timestamp json'.split(' ');

			const defaults = [
				'a',
				'b',
				'3',
				'1.5',
				'9.5',
				'false',
				'0b9b5c1e-4a53-4f0b-9d55-0c6f9b2b8a11',
				'2026-01-02',
				'2026-01-02T03:04:05.000Z',
				'{}',
			];

			const fields = [
				...types.map((type) => `${type}_required:${type}`),
				...types.map((type) => `${type}_nullable:${type}?`),
				...types.map((type, index) => `${type}_defaulted:${type}=${defaults[index]}`),
				'blob:binary?',
				'author:belongsTo:User',
				'editor:belongsTo:User?',
			];

			await succeed('make:resource', 'Sample', '--web', `--fields=${fields.join(',')}`);
			await typeCheck();
			await succeed('migrate');
			await succeed('migrate', '--test');

			// What a browser posts: a blank for every empty control, and an edit page sent back as it is.
			await writeFile(
				join(app.directory, 'tests/feature/SampleForms.test.ts'),
				`import { expect, test } from "bun:test";
import { useApplication } from "#bootstrap/testing";

const app = useApplication();

const text = (value: unknown) =>
  value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);

const form = (values: Record<string, unknown>) =>
  new URLSearchParams(
    Object.entries(values).flatMap(([name, value]): [string, string][] =>
      value === false ? [] : [[name, text(value)]],
    ),
  );

test("blank and unchanged controls are accepted", async () => {
  const user = await app.user({ role: "admin" });
  const client = app.actingAs(user);
  const posted = {
    ${types.map((type, index) => `${type}_required: ${JSON.stringify(type === 'json' ? '[1]' : type === 'boolean' ? 'on' : type === 'string' || type === 'text' ? 'x' : defaults[index])},`).join('\n    ')}
    ${types.map((type) => `${type}_nullable: null,`).join('\n    ')}
    ${types.map((type, index) => `${type}_defaulted: ${JSON.stringify(type === 'boolean' ? false : defaults[index])},`).join('\n    ')}
    author_id: user.id,
    editor_id: null,
  };

  (await client.get("samples.create")).assertOk();
  (await client.post("samples.store", form(posted))).assertRedirect("/samples");

  const stored = (await client.get("api.samples.index")).assertOk().json.data[0];

  // A blank nullable string stays text; a blank nullable value of a format is cleared.
  expect(stored.string_nullable).toBe("");
  expect(stored.uuid_nullable).toBeNull();
  expect(stored.decimal_nullable).toBeNull();
  expect(stored.timestamp_nullable).toBeNull();
  expect(stored.json_nullable).toBeNull();
  expect(stored.json_required).toEqual([1]);
  (await client.get(["samples.edit", { id: stored.id }])).assertOk();

  const { id, ...values } = stored;

  (await client.patch(["samples.update", { id }], form(values))).assertRedirect("/samples");
  (await client.get(["api.samples.show", { id }])).assertOk().assertJson(values);
  (
    await client.post("samples.store", form({ ...posted, json_required: "{" }), {
      headers: { accept: "application/json" },
    })
  ).assertInvalid("json_required");
});
`,
			);
			// The pages hydrate, and the bundler resolves the framework through the app's tsconfig alone.
			const tsconfig = join(app.directory, 'tsconfig.json');

			const original = await readFile(tsconfig, 'utf8');

			const { compilerOptions } = JSON.parse(await readFile(app.tsconfig, 'utf8'));

			const config = JSON.parse(original);

			config.compilerOptions.paths = compilerOptions.paths;
			await writeFile(tsconfig, JSON.stringify(config));

			try {
				await httpTests('tests/feature/Sample');
			} finally {
				await writeFile(tsconfig, original);
			}
		}, 180_000);
	});
}
