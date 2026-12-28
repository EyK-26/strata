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

Controllers need no `withDatabase`. With workspaces, a command uses `withWorkspace(id, ...)`.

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

`op` compares one column: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `notIn`, `isNull`, `ilike`, `tsMatch`, `json`, `array`. `escapeLike` makes user text safe inside an `ilike` pattern. `null` means `IS NULL`.

A query changes as you chain: `where` returns it. Awaiting runs it, so `async` functions return rows.

Never pass `undefined`: build optional filters with `when` or `if`. A missing workspace or owner id must fail the request, not widen the query.

## Order, limit and read

| Call                                                          | Result                                                                                                      |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `orderBy({ id: "desc" })`, `orderByDesc("id")`                | Sorts.                                                                                                      |
| `limit(n)`, `offset(n)`                                       | Bounds.                                                                                                     |
| `get()`, `first()`, `sole()`                                  | Models. `sole`: exactly one.                                                                                |
| `count()`, `exists()`, `value("name")`, `pluck("name", "id")` | Values without models.                                                                                      |
| `sum("price")`                                                | Total, or `0`. A string for decimal columns and huge totals.                                                |
| `avg("price")`                                                | Decimal string (float column: number), or `null`.                                                           |
| `min("price")`                                                | Smallest, or `null`.                                                                                        |
| `max("price")`                                                | Largest, or `null`.                                                                                         |
| `select("id", "name")`                                        | Plain records, without `$hidden` filtering. Call it just before `get`, `first` or `keysetPaginate`.         |
| `paginate({ page, perPage })`                                 | `{ data, meta: { page, per_page, total, last_page } }`. [Links](pages.md).                                  |
| `keysetPaginate({ perPage, orderBy, cursor })`                | `{ data, meta: { per_page, has_more, next_cursor, current_cursor } }`.                                      |
| `chunkById(200, async (batch) => {})`                         | Batches by primary key. Return `false` to stop.                                                             |
| `chunk(200, fn)`, `lazy(200)`                                 | Batches, or rows one by one, in query order. No `groupBy`/JSON order.                                       |
| `update(values)`, `delete()`                                  | One statement for all matches. Returns the count; no observers.                                             |
| `explain()`                                                   | The PostgreSQL plan. `explain({ analyze: true })` runs it in a rolled-back transaction. Keep plans private. |

A loop may update or delete rows, but ordered by a column it writes (`save` writes `updated_at`) it can run forever: use `chunkById`. With a join, a batch holds all its records' joined rows, without limit; `skipLocked` is refused.

`keysetPaginate` orders by columns that end with the primary key, ascending without a `direction`:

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

`DB.table` queries a table you describe:

```ts
// src/commands/ProductNames.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { DB, defineTable } from '@getstrata/framework/database';

const products = defineTable<{ id: number; name: string }>({
	name: 'products',
	primaryKey: 'id',
	columns: ['id', 'name'],
	notNull: ['id', 'name'],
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

`notNull` lets deep keyset pages use indexes; NULLs there lose rows or fail pages.

`DB.table` bypasses model casts, `$fillable` and observers. It shows soft-deleted rows unless the table declares `softDeletes: true`.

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

- Records can be saved inside or outside the transaction that read them, but not in another workspace.
- Build a query where you run it: one built before a transaction is refused inside it.
- `Database` from `@getstrata/framework/database` types a helper's database in commands, jobs and transactions: `async function rename(database: Database, name: string)`.
- A failed statement rolls back its transaction, even when caught. To continue, use a nested `DB.transaction` (a savepoint).
- `DB.transaction(work, { attempts: 3 })` retries after a serialization failure or a deadlock. Queries, after-commit work and dispatched jobs of a failed attempt are undone; an HTTP call is not. Only the outermost transaction takes `attempts`: with workspaces, a request or `withWorkspace` call already is one.
- If `afterCommit` work fails, the data is saved: do not repeat the write.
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

`DB_POOL_MAX` (default 5) is each process's pool size. A request waits up to 3 seconds for a connection, then answers 503 ([capacity](performance.md#capacity)). Set query limits in PostgreSQL: `ALTER ROLE strata_app IN DATABASE shop SET statement_timeout = '5s'`, or `SET LOCAL` inside a transaction. An aborted request cancels its running statement.

## Check the queries

In tests, `DB.expectsDatabaseQueryCount(2, work)`, `DB.detectNPlusOne(work)` and `DB.preventLazyLoading(work)` from `@getstrata/framework/database` fail on extra, repeated or lazy queries.

## What goes wrong

| Message                                             | Fix                                                          |
| --------------------------------------------------- | ------------------------------------------------------------ |
| `WHERE value for category_id must not be undefined` | Omit the filter or pass `null`.                              |
| `Invalid or duplicate keyset ordering column.`      | Use each column once and end with the primary key.           |
| `Database transaction scope is not active.`         | Build the query where you run it. Await nested transactions. |
| `Database operation failed.`                        | The error's `cause` is PostgreSQL's.                         |
| A number above `Number.MAX_SAFE_INTEGER` is refused | Pass a `bigint` or a decimal string.                         |
