# Models

A model is a class for one table, with typed fields.

```ts
// src/models/Article.ts
import { defineModel, field, type ModelQuery } from '@getstrata/framework/model';

export class Article extends defineModel({
	table: 'articles',
	fields: {
		id: field.number(),
		title: field.string(),
		body: field.string(),
		meta: field.nullable(field.json<{ words: number }>()),
		deleted_at: field.nullable(field.timestamp()),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
	softDeletes: true,
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = ['title', 'body', 'meta'] as const;
	static $hidden = ['deleted_at'];
	static $appends = ['heading'];

	getHeadingAttribute() {
		return this.get('title').toUpperCase();
	}
}

export function titled(query: ModelQuery<Article>, title: string) {
	return query.where({ title });
}
```

```ts
// src/commands/ArticleDemo.ts
import type { NamedCommand } from '@getstrata/framework/application';

import { Article, titled } from '../models/Article.ts';

export default {
	name: 'article:demo',
	description: 'Create and update an article',
	async run({ withDatabase }) {
		await withDatabase(async () => {
			const article = await Article.create({ title: 'Hello', body: 'First post', meta: null });
			await article.update({ body: 'Edited' });
			console.log(JSON.stringify(article));
			console.log(await titled(Article.query(), 'Hello').count());
		});
	},
} satisfies NamedCommand;
```

After [migrating](migrations.md), run `bun strata article:demo`. With workspaces, use `withWorkspace("1", ...)` instead of `withDatabase`.

Generate a model with `bun strata make:model Article -m --fields="title:string,body:text"`. `bun strata model:check` compares models with tables; `bun strata model:sync Article` rewrites fields from the table. A [workspace table](workspaces.md#add-a-workspace-table)'s `workspace_id` needs no field.

## Declaration

| Option            | Meaning                                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `table`, `fields` | Required. Field types: `string`, `number`, `boolean`, `timestamp`, `date`, `json<T>`, `binary`, each inside `nullable()` if the column allows null. |
| `primaryKey`      | Default `id`.                                                                                                                                       |
| `softDeletes`     | `true` uses `deleted_at`; `{ column: "archived_at" }` uses another field.                                                                           |
| `defaultOrderBy`  | Order of queries that set none.                                                                                                                     |

`timestamp` and `date` fields read as `Date`, a `date` as midnight UTC. Writes also take a string in the form validation accepts (`YYYY-MM-DD` for a `date`, an ISO time with a zone for a `timestamp`); `set` takes only a `Date`. Filters take any string PostgreSQL reads.

| Static property           | Meaning                                                                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$fillable` or `$guarded` | Which columns calls that take values may write. Declare one.                                                                                                           |
| `$casts`                  | `integer`, `boolean`, `date`, `datetime`, `json`, `json-text` (JSON in a text column), `hashed`: a write hashes the text it is given (not for the account `password`). |
| `$timestamps`             | `true` by default.                                                                                                                                                     |
| `$hidden`, `$visible`     | Which columns JSON output leaves out or keeps.                                                                                                                         |
| `$appends`                | Accessors to add to JSON: `heading` calls `getHeadingAttribute()`.                                                                                                     |

## Reads and writes

| Call                                                            | Result                                                                       |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `Article.find(id)`, `findOrFail(id)`                            | A model, or `null` / a "not found" error.                                    |
| `Article.all()`, `Article.where(...)`                           | See [queries](queries.md).                                                   |
| `Article.create(values, forced)`                                | The saved model. `forced` skips `$fillable`.                                 |
| `firstOrCreate(match, values)`, `updateOrCreate(match, values)` | Index the matched columns as unique.                                         |
| `insertMany(rows)`                                              | Saves many rows without observers.                                           |
| `article.get("title")`, `set("title", v)`, `save()`             | Read, assign and save. `set` skips `$fillable`; never pass it request input. |
| `article.update(values)`, `fill(values)`                        | Assign; `update` also saves.                                                 |
| `article.isDirty()`, `wasChanged()`, `refresh()`, `fresh()`     | Inspect and reload.                                                          |
| `article.increment("views")`, `touch()`, `replicate()`          | Count up, bump `updated_at`, copy.                                           |
| `article.delete()`, `restore()`                                 | With `softDeletes`, mark and unmark the row.                                 |
| `article.makeHidden("body")`, `makeVisible("deleted_at")`       | Change JSON output for one instance.                                         |

`create`, `update`, `fill` and their relatives throw a `TypeError` for a value outside `$fillable`, and ignore `undefined`. Take ids of related records out first; `create` takes them as `forced`.

JSON output includes appended and loaded relation values, not hidden columns. For stable public responses, return a [resource](routing.md). Decimal and bigint columns are read as strings: declare them `field.string()`.

An `encrypted()` field is a string [stored as ciphertext](encryption.md).

## Accounts

`User.findByEmail(email)` finds an account by its address, [encrypted](encryption.md) or not. It
returns `null` for an unknown address, an account outside the current workspace and a value that is
not a string.

Add `users` columns to the `fields` of `defineAccountModel`; change them with:

```ts fragment
await User.updateProfile(user.id, { bio: input.bio });
```

Await it before the next query. It takes no other column and returns the record, or `null` for an
unknown id. `$fillable` does not limit it, so name each column. It also changes accounts outside the
current workspace. For another user's id, first check who may change it and,
with workspaces, the `status` of `services.workspaces.member(id)`.

## Search over a relation

A callback given to `where` or `orWhere` is a parenthesised group. It filters like the query, relations included; related models still skip deleted records and stay in the workspace. Tickets whose subject or a message matches:

```ts
// src/models/Ticket.ts
import { defineModel, escapeLike, field, op } from '@getstrata/framework/model';

export class TicketMessage extends defineModel({
	table: 'ticket_messages',
	fields: { id: field.number(), ticket_id: field.number(), body: field.string() },
}) {}

export class Ticket extends defineModel({
	table: 'tickets',
	fields: { id: field.number(), subject: field.string() },
}) {
	messages() {
		return this.hasMany(TicketMessage, 'ticket_id');
	}
}

export function searchTickets(text: string) {
	const like = op({ ilike: `%${escapeLike(text)}%` });

	return Ticket.query().where((either) =>
		either
			.where({ subject: like })
			.orWhere((other) => other.whereHas('messages', (messages) => messages.where({ body: like }))),
	);
}
```

Later filters apply to both sides: `searchTickets('refund').whereNotNull('subject')`.

## Factories and seeders

`bun strata make:factory Article` writes `src/db/factories/ArticleFactory.ts`. A factory has `make` (in memory), `create` (saved), `count(n)`, `state(values)`, `sequence(a, b)`, `for(parent)`, `has(childFactory, "article_id")`, `makeMany`, `createMany`, `afterMaking` and `afterCreating`. See [seeding](migrations.md#seed).

## What goes wrong

| Message                                                  | Fix                                                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `Mass assignment is not configured for Product.`         | Declare `static $fillable` or `$guarded`.                                                      |
| `Cannot assign "stock" to Product: ...`                  | List `stock` in `$fillable`, or pass it as `forced`.                                           |
| `Product 999 not found.`                                 | No row; HTTP answers 404.                                                                      |
| `Queries require an active model scope`                  | Run the query in a request, job or scheduled task, or inside `withDatabase` / `withWorkspace`. |
| `model:check` reports `column stock is not in the model` | Run `bun strata model:sync Product`.                                                           |
| Type error in a factory after adding a column            | Add the column to the factory's `definition`.                                                  |

A streaming response body is outside its request: [read the rows first](responses.md#export-rows-as-a-file).
