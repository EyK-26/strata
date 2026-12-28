# Migrations

A migration changes the schema. Files in `src/db/migrations` run in name order.

```sh
bun strata make:migration add_stock_to_products
bun run db:migrate
```

```ts
// src/db/migrations/20270101000000_add_reviews.ts
import { defineMigration } from '@getstrata/framework/database';

export default defineMigration({
	name: '20270101000000_add_reviews',
	up(schema) {
		schema.table('products', (table) => {
			table.integer('stock').default(0);
			table.softDeletes();
		});
		schema.create('reviews', (table) => {
			table.id();
			table.foreignId('product_id').constrained('products').cascadeOnDelete();
			table.string('body', 500);
			table.integer('rating');
			table.timestamps();
			table.index(['product_id']);
		});
	},
	down(schema) {
		schema.drop('reviews');
		schema.table('products', (table) => {
			table.dropColumn('stock');
			table.dropSoftDeletes();
		});
	},
});
```

`make:migration name --fields="name:string,price:decimal"` fills in a table. Without `--fields`, `up` and `down` throw until you write them.

## Columns

| Call                                                     | PostgreSQL                                              |
| -------------------------------------------------------- | ------------------------------------------------------- |
| `id()`, `bigId()`                                        | `serial`, `bigserial` primary key                       |
| `integer`, `bigInteger`, `float`, `decimal(name, 10, 2)` | numbers                                                 |
| `string(name, length?)`, `text`                          | `varchar`, `text`                                       |
| `boolean`, `uuid`, `date`, `time`, `timestamp`, `binary` | native types                                            |
| `enum(name, values)`                                     | `text` with a check                                     |
| `json`                                                   | `jsonb`                                                 |
| `foreignId(name)`                                        | a key column; `foreignId(name, "bigint")` for `bigId()` |
| `timestamps()`, `softDeletes()`                          | `created_at`, `updated_at`; `deleted_at`                |

Columns are `NOT NULL` unless you add `.nullable()`. Also: `.default(value)`, `.defaultRaw(sql)`, `.unique()`, `.primary()`, `.check(sql)`, `.constrained(table)`, `.references(table, column)`, `.cascadeOnDelete()`, `.nullOnDelete()`.

Table calls: `primary(columns)`, `unique(columns, name?)`, `index(columns, options?)`, `partialIndex(columns, where)`, `ginIndex(column)`, `foreignKey(columns, table, references)`, `dropColumn`, `dropIndex`. Every call must apply exactly: a name that is taken or missing fails the migration. Raw SQL strings are your code: never put input in them.

`schema.raw(sql)` adds a statement the builder lacks: `schema.raw('CREATE INDEX products_name_lower ON products (lower(name))')`. The second argument of `up` and `down` reads and writes rows. Both run in the order written.

For a table that belongs to a workspace, use `schema.createWorkspaceTable`, see [workspaces](workspaces.md#add-a-workspace-table).

## Commands

| Command                | Does                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `bun strata migrate`   | Applies pending files. `--pretend` lists their names, `--seed` seeds afterwards, `--test` uses the test database. |
| `migrate:status`       | Lists applied, pending and missing files. `--check` exits 1 unless all are applied; `--json`.                     |
| `migrate:rollback`     | Undoes the last batch, or `--step n`. Needs `--force` outside local, development and test.                        |
| `migrate:fresh --seed` | Drops everything and migrates. Local, development and test only.                                                  |

Each migration runs in its own transaction; a rollback undoes its batch in one. For `CREATE INDEX CONCURRENTLY`, set `transactional: false` on a migration that does nothing else, because its statements are not undone when it fails. Drop the invalid index a failure leaves before you migrate again. An applied migration is not run again when its file changes: add a new one.

## Seed

`src/db/seed.ts` is your development data. `bun strata db:seed` runs it and refuses production and staging.

```ts
// src/db/seeders/ProductSeeder.ts
import type { SeedContext } from '@getstrata/framework/application';

import { Product } from '../../models/Product.ts';

export default async function ProductSeeder(_context: SeedContext) {
	await Product.firstOrCreate({ name: 'Lamp' }, { price: '5.00' });
}
```

`bun strata make:seeder ProductSeeder` creates one, and `bun strata db:seed ProductSeeder` runs it (add `--workspace 1` with workspaces). The seed context has `accounts.create({ name, email, password, verified })` for users. [Factories](models.md#factories-and-seeders) build many rows.

## What goes wrong

| Message                                               | Fix                                                                                                       |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `Cannot roll back products while it contains data.`   | Generated `down` methods refuse to drop a table that has rows. Delete the rows, or write a new migration. |
| `Implement the migration up step before applying it.` | Fill in `up` and `down`.                                                                                  |
| A missing file in `migrate:status`                    | Restore the applied file.                                                                                 |
| `migrate` names a login and cannot connect            | Check `DATABASE_URL` and `MIGRATION_DATABASE_URL`, see [database roles](database-roles.md).               |

`strata start` does not migrate in production. Run `bun strata migrate` as a deployment step, see [deployment](deployment.md).
