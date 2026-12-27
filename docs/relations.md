# Relations

A relation is a method on a [model](models.md). This example adds reviews to the generated `Product` model.

```ts
// src/models/Review.ts
import { defineModel, field } from '@getstrata/framework/model';

export class Review extends defineModel({
	table: 'reviews',
	fields: {
		id: field.number(),
		product_id: field.number(),
		body: field.string(),
		rating: field.number(),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
}) {
	static $fillable = ['product_id', 'body', 'rating'] as const;
}
```

```ts
// src/models/Product.ts
import { defineModel, field } from '@getstrata/framework/model';

import { Review } from './Review.ts';

export class Product extends defineModel({
	table: 'products',
	fields: {
		id: field.number(),
		name: field.string(),
		price: field.string(),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
}) {
	static $fillable = ['name', 'price'] as const;

	reviews() {
		return this.hasMany(Review, 'product_id');
	}
}
```

```ts
// src/commands/ReviewDemo.ts
import type { NamedCommand } from '@getstrata/framework/application';

import { Product } from '../models/Product.ts';
import type { Review } from '../models/Review.ts';

export default {
	name: 'review:demo',
	description: 'List products with their reviews',
	async run({ withDatabase }) {
		await withDatabase(async () => {
			const products = await Product.query().with('reviews').withCount('reviews').get();
			for (const product of products) {
				console.log(product.get('name'), product.loaded<Review[]>('reviews'));
			}
		});
	},
} satisfies NamedCommand;
```

The table needs `product_id` with a foreign key, see [migrations](migrations.md). `bun strata make:resource Review --crud --fields="product:belongsTo:Product"` writes it and prints the inverse method to add.

## Relation methods

| Method                                                                               | Keys after the target model                                                 |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `belongsTo(Target, foreignKey?, ownerKey?)`                                          | Foreign key on this table.                                                  |
| `hasOne(Target, foreignKey?, localKey?)`                                             | Foreign key on the other table. Add `.latestOfMany()` or `.oldestOfMany()`. |
| `hasMany(Target, foreignKey?, localKey?)`                                            | Foreign key on the other table.                                             |
| `belongsToMany(Target, pivot?, foreignPivotKey?, relatedPivotKey?)`                  | Pivot table and its two keys.                                               |
| `hasManyThrough(Target, Through, firstKey?, secondKey?, localKey?, secondLocalKey?)` | Through a second model.                                                     |
| `morphOne`, `morphMany(Target, name, typeKey?, idKey?, type?)`                       | Polymorphic type and id columns on the other table.                         |
| `morphTo(typeMap, name, typeKey?, idKey?)`                                           | `typeMap` lists the allowed `type` values and their models.                 |

Omitted keys follow the table and primary-key names. For two models that import each other, pass `() => Target`.

## Load and use

| Call                                                                                      | Result                                                                                                                                     |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `await product.reviews()`                                                                 | Loads now.                                                                                                                                 |
| `await product.reviews().get()`                                                           | Same, and allowed when lazy loading is forbidden.                                                                                          |
| `Product.query().with("reviews", "reviews.author")`                                       | Loads for all rows in few queries.                                                                                                         |
| `product.loaded<Review[]>("reviews")`                                                     | Reads what `with` loaded.                                                                                                                  |
| `product.loadMissing("reviews")`                                                          | Loads what is not loaded.                                                                                                                  |
| `withCount("reviews")`, `withSum("reviews", "rating")`, `withAvg(...)`, `withExists(...)` | Adds `reviews_count`, `reviews_sum_rating`, `reviews_avg_rating`, `reviews_exists`. A last argument renames. Averages are decimal strings. |

Every way of loading gives models of the related class, so their `$hidden` and `$casts` apply. `toJSON` includes loaded relations; `toObject` holds the columns only.

## Query a relation

`product.reviews()` returns a new query each call. Every kind has `where` (a plain object of conditions), `orderBy`, `limit`, `get`, `first`, `count`, `exists`, `pluck`, `value`, `paginate` and `query()`. `product.reviews().query()` is the model's own [query](queries.md), held to this product: it has the query methods (`whereIn`, `orWhere`, `with`, `keysetPaginate`), and `orWhere` does not reach other products. Its `update` and `delete` write only this product's rows and need no further `where`. On a `belongsToMany` they write the related records, not the links.

Some refuse. `hasManyThrough` joins the through model: no `keysetPaginate`, `update` or `delete`. `hasOne`, `morphOne` and a relation with `limit` are limited queries: the same three refuse. After `orderBy`, `update` and `delete` refuse.

| Kind             | Gives       | Writes and other methods                                                                                |
| ---------------- | ----------- | ------------------------------------------------------------------------------------------------------- |
| `hasMany`        | many        | `create`, `createMany`, `save`                                                                          |
| `hasOne`         | one or null | `create`, `save`, `latestOfMany`, `oldestOfMany`                                                        |
| `morphMany`      | many        | `create`, `save`                                                                                        |
| `morphOne`       | one or null | `create`, `save`                                                                                        |
| `belongsTo`      | one or null | `associate`, `dissociate`                                                                               |
| `belongsToMany`  | many        | `create`, `attach`, `detach`, `toggle`, `sync`, `syncWithoutDetaching`, `withPivotValues`               |
| `hasManyThrough` | many        | none                                                                                                    |
| `morphTo`        | one or null | none. `where` applies to whichever model the row names; `query()` throws when it names none of the map. |

## Filter by a relation

```ts
// src/commands/ReviewSearch.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { op } from '@getstrata/framework/model';

import { Product } from '../models/Product.ts';

export default {
	name: 'review:search',
	description: 'Filter products by their reviews',
	async run({ withDatabase }) {
		await withDatabase(async () => {
			const good = await Product.query()
				.whereHas('reviews', (reviews) => reviews.where({ rating: op({ gte: 4 }) }))
				.get();
			const none = await Product.query().doesntHave('reviews').count();
			console.log(good.length, none);
		});
	},
} satisfies NamedCommand;
```

`has`, `whereRelation("reviews", { rating: 5 })` and `withWhereHas` (filter and load with one constraint) work the same way. `whereBelongsTo(category, "category")` filters by a saved parent.

## Write through a relation

- `createMany(rows)` on `hasMany`, and `create(values)` on `belongsToMany`, write everything or nothing.
- `await child.associate(parent)` and `dissociate()` save the foreign key of a `belongsTo`.
- On `belongsToMany`: `attach(ids)`, `detach(ids?)`, `toggle(ids)`, `sync(ids)`, `syncWithoutDetaching(ids)` and `withPivotValues(values)`. `sync` removes every link you do not list. `detach` removes links, not records.
- Put a primary key or unique index on the pivot columns.

## What goes wrong

| Message                                                                | Fix                                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `Implicit relation loading disabled. Use with() or an explicit get().` | You called a relation inside `DB.preventLazyLoading`. Load it with `with`. |
| `Potential N+1 query.`                                                 | Raised by `DB.detectNPlusOne`. Use `with` for the repeated query.          |
| A second `withWhereHas` on one relation throws                         | Combine the conditions in one callback.                                    |

See [queries](queries.md#check-the-queries) for these diagnostics.
