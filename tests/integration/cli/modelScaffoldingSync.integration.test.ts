import { beforeAll, expect, test } from 'bun:test';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describeScaffoldedApps } from '../../helpers/scaffoldedApp';

describeScaffoldedApps('model:sync and existing tables', (project) => {
	const { succeed, typeCheck, httpTests, follow } = project;

	beforeAll(project.addCatalog);

	const migrationFile = async (suffix: string) => {
		const directory = join(project.app.directory, 'src/db/migrations');

		const file = (await readdir(directory)).find((name) => name.endsWith(`${suffix}.ts`));

		return join(directory, file ?? '');
	};

	const model = () => readFile(join(project.app.directory, 'src/models/Product.ts'), 'utf8');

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
			join(project.app.directory, 'src/db/migrations/99990101000000_doubled.ts'),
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
				cwd: project.app.directory,
			});

			expect(formatted.exitCode).toBe(0);
		}

		await succeed('migrate', '--test');
		await httpTests();

		// A required reference: the lines compile.
		const depot = join(project.app.directory, 'src/models/Depot.ts');

		const synced = await readFile(depot, 'utf8');

		await succeed('make:migration', 'add_shop_to_depots', '--fields=shop:belongsTo');
		await succeed('migrate');

		const printed = await succeed('model:sync', 'Depot');

		expect(printed).toContain('shop_id: [rule.required(),');
		const undo = await follow(printed);

		await typeCheck();
		await undo();
		await succeed('migrate:rollback');
		await writeFile(depot, synced);
		await rm(await migrationFile('_add_shop_to_depots'));
	});

	test('a migration that adds a column is reported, synced and reversible', async () => {
		await succeed('make:migration', 'add_stock_to_products', '--fields=stock:integer?');
		const before = await model();

		expect(await succeed('migrate')).toContain(
			'Product: column stock is not in the model; run bun strata model:sync Product',
		);
		const drifted = await project.app.strata(['model:check', '--json']);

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
		expect((await project.app.strata(['doctor'])).stdout).toContain('model-drift');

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
		const dropped = await project.app.strata(['model:check', 'Product']);

		expect(dropped.stdout).toContain('field stock has no column in products');
		await succeed('model:sync', 'Product');
		expect(await model()).toBe(before);
	});

	test('a column added to the accounts is synced into a model that imports no field', async () => {
		const file = join(project.app.directory, 'src/models/User.ts');

		const before = await readFile(file, 'utf8');

		expect(before).not.toMatch(/\bfield\b/);
		await succeed('make:migration', 'add_bio_to_users', '--fields=bio:text?');
		await succeed('migrate');

		const synced = await succeed('model:sync', 'User');

		// $fillable limits no write of an account.
		expect(synced).not.toContain('$fillable');
		expect(synced).toContain('Change bio with User.updateProfile(id, values).');
		expect(await readFile(file, 'utf8')).toContain('bio: field.nullable(field.string())');
		// The command loads the application, so the model imports what it names.
		await succeed('model:check', 'User');
		await typeCheck();

		await succeed('migrate:rollback');
		await writeFile(file, before);
		await rm(await migrationFile('_add_bio_to_users'));
	});

	test('a column still listed in $fillable is not removed from the fields', async () => {
		await succeed('make:migration', 'remove_qty_from_products', '--fields=qty:integer');
		expect(await readFile(await migrationFile('_remove_qty_from_products'), 'utf8')).toContain(
			'table.dropColumn("qty")',
		);
		await succeed('migrate');
		const before = await model();

		const refused = await project.app.strata(['model:sync', 'Product']);

		expect(refused.code).toBe(1);
		expect(refused.stdout).toContain('remove qty from $fillable first');
		expect(await model()).toBe(before);
		await succeed('migrate:rollback');
		await succeed('model:check');
	});

	test('a model over a view is compared by its columns', async () => {
		const change = async (statements: string) => {
			const sql = new Bun.SQL(project.app.env.MIGRATION_DATABASE_URL ?? '');

			try {
				await sql.unsafe(statements);
			} finally {
				await sql.close();
			}
		};

		await change(`ALTER TABLE shops RENAME TO shop_rows;
CREATE VIEW shops WITH (security_invoker = true) AS SELECT * FROM shop_rows;
GRANT SELECT ON shops TO ${project.app.roles.runtime}`);
		try {
			// PostgreSQL knows no nullability for a view column, so none is reported.
			expect(await succeed('model:check', 'Shop')).toContain('match their tables');
			await change(`CREATE OR REPLACE VIEW shops WITH (security_invoker = true)
AS SELECT *, 1 AS extra FROM shop_rows`);
			const drifted = await project.app.strata(['model:check', 'Shop']);

			expect(drifted.stdout).toContain('column extra is not in the model');
			expect((await project.app.strata(['doctor'])).stdout).toMatch(/warning\s+model-drift/);
		} finally {
			await change('DROP VIEW shops; ALTER TABLE shop_rows RENAME TO shops');
		}
	});

	test('--from-table writes the model of an existing table and leaves out what it cannot', async () => {
		await succeed('make:migration', 'create_legacy_things_table');
		const sql = new Bun.SQL(project.app.env.MIGRATION_DATABASE_URL ?? '');

		try {
			await sql.unsafe(
				`CREATE TYPE mood AS ENUM ('calm');
CREATE TABLE archive_records (code uuid PRIMARY KEY, amount numeric(10,2) NOT NULL, total bigint, feel mood,
 tags text[], deleted_at timestamptz);
${
	project.profile.tenancy === 'rls'
		? `ALTER TABLE archive_records ENABLE ROW LEVEL SECURITY; ALTER TABLE archive_records FORCE ROW LEVEL SECURITY;`
		: ''
}
GRANT SELECT ON archive_records TO ${project.app.roles.runtime}`,
			);
		} finally {
			await sql.close();
		}

		const created = await succeed('make:model', 'ArchiveRecord', '--from-table', 'archive_records');

		expect(created).toContain('Not declared: column "tags" (text[])');
		const source = await readFile(
			join(project.app.directory, 'src/models/ArchiveRecord.ts'),
			'utf8',
		);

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
		const missing = await project.app.strata(['make:model', 'Ghost', '--from-table', 'ghosts']);

		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain('does not exist');

		const shown = JSON.parse(await succeed('model:show', 'Product', '--json'));

		expect(shown).toMatchObject({
			table: 'products',
			timestamps: true,
			softDeletes: false,
			tenancy: {
				application: project.profile.tenancy,
				column: project.profile.tenancy === 'rls' ? 'tenant_id' : null,
			},
			relations: [{ name: 'shop', kind: 'belongsTo', model: 'Shop', foreignKey: 'shop_id' }],
		});
	});
});
