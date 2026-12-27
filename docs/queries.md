# Queries

```ts
// src/commands/ProductSearch.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { escapeLike, op } from '@getstrata/framework/model';

import { Product } from '../models/Product.ts';

export default {
	name: 'product:search',
	description: 'Search products',
	arguments: [{ name: 'text', description: 'Part of the name' }],
	async run({ args, withDatabase }) {
		await withDatabase(async () => {
			const page = await Product.query()
				.where({ name: op({ ilike: `%${escapeLike(args.text ?? '')}%` }) })
				.orderBy({ name: 'asc' })
				.paginate({ page: 1, perPage: 20 });
			console.log(page.data.length, page.meta.total);
		});
	},
} satisfies NamedCommand;
```

A controller queries the same way, without `withDatabase`. With workspaces, a command uses `withWorkspace(id, ...)`.

## Filters

| Method                                               | Meaning                                                               |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| `where({ a: 1, b: 2 })`, `orWhere(...)`              | Equality, joined with AND.                                            |
| `where((q) => q.where(...).orWhere(...))`            | A group in parentheses. It takes every filter below except the last.  |
| `whereHas('messages', ...)`, `whereDoesntHave`       | Rows by their [related records](models.md#search-over-a-relation).    |
| `whereNull`, `whereNotNull`, `whereIn`, `whereNotIn` | Null and list tests.                                                  |
| `when(value, (q, value) => ...)`                     | Adds a filter only if `value` is truthy.                              |
| `whereFullText(['name'], text)`, `orWhereFullText`   | PostgreSQL text search. Index the same columns with `table.fullText`. |
| `withTrashed()`, `onlyTrashed()`                     | Include soft-deleted rows.                                            |

`op` combines comparisons for one column: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `notIn`, `isNull`, `ilike`, `tsMatch`, `json`, `array`. `escapeLike` makes user text safe inside an `ilike` pattern. `null` means `IS NULL`.

Awaiting runs a query, so an `async` function that returns one returns its rows.

Never pass `undefined`: build optional filters with `when` or `if`. A missing workspace or owner id must fail the request, not widen the query.

## Order, limit and read

| Call                                                          | Result                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `orderBy({ id: "desc" })`, `orderByDesc("id")`                | Sorts.                                                                                                              |
| `limit(n)`, `offset(n)`                                       | Bounds.                                                                                                             |
| `get()`, `first()`, `sole()`                                  | Models. `sole` requires exactly one row.                                                                            |
| `count()`, `exists()`, `value("name")`, `pluck("name", "id")` | Values without models.                                                                                              |
| `select("id", "name")`                                        | Plain records, without `$hidden` filtering. Call it last, before `get`, `first` or `keysetPaginate`.                |
| `paginate({ page, perPage })`                                 | `{ data, meta: { page, per_page, total, last_page } }`.                                                             |
| `keysetPaginate({ perPage, orderBy, cursor })`                | `{ data, meta: { per_page, has_more, next_cursor, current_cursor } }`.                                              |
| `chunkById(200, async (batch) => {})`                         | Batches by primary key. Return `false` to stop.                                                                     |
| `lazy()`                                                      | Async iterator over all rows.                                                                                       |
| `update(values)`, `delete()`                                  | One statement for all matches. Returns the count; no observers.                                                     |
| `explain()`                                                   | The PostgreSQL plan. `explain({ analyze: true })` runs it in a rolled-back transaction. Do not show plans to users. |

`keysetPaginate` orders by columns that end with the primary key, and `direction` takes `'asc'` or `'desc'` in either case, ascending when left out:

```ts
// src/commands/ProductFeed.ts
import type { NamedCommand } from '@getstrata/framework/application';

import { Product } from '../models/Product.ts';

export default {
	name: 'product:feed',
	description: 'Read products page by page',
	async run({ withDatabase }) {
		await withDatabase(async () => {
			const orderBy = [{ column: 'id', direction: 'asc' }] as const;
			const first = await Product.query().keysetPaginate({ perPage: 50, orderBy: [...orderBy] });
			if (first.meta.next_cursor) {
				await Product.query().keysetPaginate({
					perPage: 50,
					orderBy: [...orderBy],
					cursor: first.meta.next_cursor,
				});
			}
		});
	},
} satisfies NamedCommand;
```

## Without a model

`DB.table` queries a table that you describe:

```ts
// src/commands/ProductNames.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { DB, defineTable } from '@getstrata/framework/database';

const products = defineTable<{ id: number; name: string }>({
	name: 'products',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

export default {
	name: 'product:names',
	description: 'List product names',
	async run({ withDatabase }) {
		await withDatabase(async () => {
			const rows = await DB.table(products).where({ name: 'Lamp' }).get();
			console.log(rows.map((row) => row.name));
		});
	},
} satisfies NamedCommand;
```

`DB.table` bypasses your model: scopes, casts, `$fillable` and observers. It shows soft-deleted rows unless the table declares `softDeletes: true`. A query scope is not access control: check the user's rights yourself.

## Transactions

```ts
// src/commands/Reprice.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { DB } from '@getstrata/framework/database';

import { Product } from '../models/Product.ts';

export default {
	name: 'product:reprice',
	description: 'Change one price under a row lock',
	async run({ withDatabase }) {
		await withDatabase(async () => {
			await DB.transaction(async (tx) => {
				const product = await Product.query().where({ id: 1 }).lockForUpdate().first();
				await product?.update({ price: '9.00' });
				tx.afterCommit(async () => console.log('saved'));
			});
		});
	},
} satisfies NamedCommand;
```

- A record can be read before a transaction and saved inside it, or the reverse. It stays with its workspace: load it again in another one.
- Build a query where you run it. One built before a transaction and run inside it is refused.
- A helper that takes the database types it as `Database` from `@getstrata/framework/database`, which accepts the database of a command or job and a transaction: `async function rename(database: Database, name: string)`.
- A nested `DB.transaction` is a savepoint. A failed statement rolls back its transaction even if you catch the error; put it in a nested transaction to continue.
- `DB.transaction(work, { attempts: 3 })` retries after a serialization failure or a deadlock. Queries, after-commit work and dispatched jobs of a failed attempt are undone; an HTTP call is not. Only the outermost transaction takes `attempts`. With workspaces, each request and each `withWorkspace` call is already a transaction, so it is refused there.
- `afterCommit` runs after the commit. If it fails, the data is already saved: do not repeat the write.
- `lockForUpdate({ wait: "skipLocked" })` and `sharedLock()` need a transaction.
- For your own SQL: `tx.execute({ text: "SELECT ... WHERE id = $1", params: [id] })`. Never build the text from input.

## Scripts

A file run with `bun strata run src/scripts/count.ts` boots the application itself:

```ts
// src/scripts/count.ts
import { bootApplication } from '@getstrata/framework/application';

import app from '../app.ts';
import { Product } from '../models/Product.ts';

const boot = await bootApplication(app);
try {
	await boot.commandScope.withDatabase(async () => console.log(await Product.query().count()));
} finally {
	await boot.application.stop({ reason: 'SCRIPT_DONE' });
}
```

## Connections and timeouts

`DB_POOL_MAX` (default 5) is the pool size of each process. `DB_CONNECTION_TIMEOUT` and `DATABASE_POOL_TIMEOUT` (10 seconds) bound waiting for a connection. Set query limits in PostgreSQL, for example `ALTER ROLE strata_app IN DATABASE shop SET statement_timeout = '5s'`, or `SET LOCAL` inside a transaction. An aborted request cancels its running statement.

## Check the queries

In tests, `DB.expectsDatabaseQueryCount(2, work)`, `DB.detectNPlusOne(work)` and `DB.preventLazyLoading(work)` from `@getstrata/framework/database` fail on extra, repeated or lazy queries.

## What goes wrong

| Message                                             | Fix                                                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `WHERE value for category_id must not be undefined` | Omit the filter or pass `null`.                                                                       |
| `Invalid or duplicate keyset ordering column.`      | Use each column once and end with the primary key.                                                    |
| `Invalid ordering direction: expected asc or desc.` | Pass `'asc'` or `'desc'`.                                                                             |
| `Database transaction scope is not active.`         | A query built outside a transaction ran inside it, or after its own ended. Build it where you run it. |
| `Database operation failed.`                        | The error's `cause` is PostgreSQL's.                                                                  |
| A number above `Number.MAX_SAFE_INTEGER` is refused | Pass a `bigint` or a decimal string.                                                                  |
