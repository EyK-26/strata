# Validation

A request class lists the rules for each field. Give it to a route, and the handler receives the
validated values.

```ts
// src/http/requests/SaveProductRequest.ts
import { FormRequest, rule } from '@getstrata/framework/validation';

export default class SaveProductRequest extends FormRequest.rules({
	name: [rule.required(), rule.string(), rule.maxLength(100)],
	price: [rule.required(), rule.decimal(2)],
	tags: [rule.optional(), rule.array(rule.string())],
}) {}
```

```ts
// src/routes/api.ts
import { type Context, defineRoutes, post } from '@getstrata/framework/routes';

import SaveProductRequest from '../http/requests/SaveProductRequest.ts';
import { toProductResource } from '../http/resources/ProductResource.ts';
import { Product } from '../models/Product.ts';

export default defineRoutes({
	save: post(
		'/products/import',
		({ input }: Context<{ input: typeof SaveProductRequest }>) =>
			Product.create({ name: input.name, price: input.price }),
		{ input: SaveProductRequest, output: toProductResource, auth: 'required' },
	),
});
```

Invalid input answers 422 and the handler does not run:

```json
{
	"error": "The given data was invalid.",
	"code": "validation_failed",
	"details": { "name": ["\"name\" is required."] }
}
```

Unknown fields are dropped. Nested errors use dots, such as `items.0.quantity`.

A message names its field. To give it a label, write the field as `{ label, rules }`:

```ts fragment
due_on: { label: 'Delivery day', rules: [rule.required(), rule.date()] },
```

`FormRequest` reads JSON. `WebFormRequest` reads HTML forms and JSON with the same rules. In a
[page](pages.md#forms), the form shows the errors again.

Without a route, call it yourself: `await new SaveProductRequest().validate(request)`.

The `details` of a `ValidationError` are messages by field, in the visitor's language; no other
error's are translated. Put a value a program reads in `code`.

## Rules

Every rule is a member of `rule`.

| Rules                                                          | Meaning                                                |
| -------------------------------------------------------------- | ------------------------------------------------------ |
| `required()`                                                   | Present and not empty.                                 |
| `present()`                                                    | Present and not `null`. `[]`, `""`, `0`, `false` pass. |
| `optional()`, `sometimes()`                                    | May be absent. `sometimes` skips all checks then.      |
| `nullable()`                                                   | `null` is kept, so an update can clear a column.       |
| `string()`, `email()`, `url()`                                 | Text.                                                  |
| `integer({ minimum, maximum })`, `number()`                    | Numbers.                                               |
| `decimal(2)`, `bigint()`                                       | Kept as strings, with every digit.                     |
| `boolean()`, `enum(['a', 'b'])`                                | Fixed values.                                          |
| `date()`, `timestamp()`                                        | ISO 8601; a timestamp needs a time zone.               |
| `array(rule)`, `object({ ... })`, `json()`                     | Structures.                                            |
| `minLength`, `maxLength`, `pattern`, `multipleOf`              | Limits.                                                |
| `same`, `different`, `confirmed`, `before`, `after`            | Compare with another field.                            |
| `requiredIf`, `requiredUnless`, `requiredWith`, `prohibitedIf` | Depend on another field.                               |
| `distinct('sku')`                                              | No repeated value across an array of objects.          |
| `file({ types, maxBytes })`                                    | An [upload](storage.md#uploads).                       |
| `message(rule, text)`                                          | The same rule with your message.                       |

`requiredIf` and friends compare the values as sent. Trim in `prepareForValidation` when a
condition must see the trimmed value.

A function also is a rule: it gets the value, then the field's name and the whole input, and
returns an error message or `undefined`. It also runs for a field that was not sent:

```ts
// src/rules/evenNumber.ts
import type { ValidationRule } from '@getstrata/framework/validation';

export const evenNumber: ValidationRule = (value, field) =>
	value === undefined || Number(value) % 2 === 0 ? undefined : `"${field}" must be even.`;
```

## Rules that query the database

Override `databaseRules`. `unique` and `exists` take a query:

```ts
// src/http/requests/NewProductRequest.ts
import { FormRequest, rule, unique } from '@getstrata/framework/validation';

import { Product } from '../../models/Product.ts';

export default class NewProductRequest extends FormRequest.rules({
	name: [rule.required(), rule.string()],
}) {
	protected override databaseRules() {
		return { name: unique((name: string) => Product.where({ name }), 'This name is taken.') };
	}
}
```

On an update, leave out the row itself:
`databaseRules(_request, { id })` receives the route's parameters, so add
`.whereNotIn('id', [Number(id)])`. `make:resource` writes both for a `:unique` field.

These run after the other rules pass. Keep a unique index in the database too, since two
requests can pass the check at once. When the index refuses a write, and it covers one field of the
route's input (besides `tenant_id`), the answer is the same 422 for that field, on JSON and forms.
With workspaces, the index must keep its default name. Otherwise the answer is 409.

In a workspace application, `activeWorkspaceMember()` from
`@getstrata/framework/auth` accepts only the id of an active member.

## Hooks

| Method                          | Use                                           |
| ------------------------------- | --------------------------------------------- |
| `authorize(request)`            | Return `false` to answer 403.                 |
| `prepareForValidation(payload)` | Change the raw input first.                   |
| `afterValidation(values)`       | Check across fields; throw `ValidationError`. |

## HTML forms

A blank field counts as not filled in, except for a plain `string()`, which keeps `""`. An
unchecked checkbox of a `boolean()` field is `false`. An `array()` field receives all values of
`tags` or `tags[]`. Name a field that must not be sent back after an error in `static sensitive`:

```ts
import { rule, WebFormRequest } from '@getstrata/framework/validation';

export class OpenAccount extends WebFormRequest.rules({
	iban: [rule.required(), rule.string()],
}) {
	static sensitive = ['iban'];
}
```

Passwords, tokens, keys and card numbers are never sent back.

## Query strings

`QueryFormRequest` validates the query of a `GET`. Values arrive as text, and `rule.integer()`
turns them into numbers. An absent field stays absent, and a blank value counts as absent, as in a
form, except for a plain `string()`. The hooks above are for request bodies.

```ts
import { QueryFormRequest, rule } from '@getstrata/framework/validation';

export class SearchProducts extends QueryFormRequest.rules({
	term: [rule.sometimes(), rule.string()],
	limit: [rule.sometimes(), rule.integer({ minimum: 1 })],
}) {}
```

Use it as `query: SearchProducts` on the route and read `query` in the handler. OpenAPI and the SDK
list its fields as query parameters.

## Live validation

`validationEndpoint(SaveProductRequest)` answers 204 or the same 422 without running the write.
Call it from its own `POST` route with the same access options:

```ts
// src/routes/api.ts
import { defineRoutes, post } from '@getstrata/framework/routes';
import { validationEndpoint } from '@getstrata/framework/validation';

import SaveProductRequest from '../http/requests/SaveProductRequest.ts';

export default defineRoutes({
	check: post('/products/validate', validationEndpoint(SaveProductRequest), { auth: 'required' }),
});
```

## When something fails

| Symptom                           | What to do                                                      |
| --------------------------------- | --------------------------------------------------------------- |
| A field is missing in the handler | Add it to the rules. Unknown fields are dropped.                |
| `415` on a JSON request           | Send `Content-Type: application/json`, or use `WebFormRequest`. |
| A type error on `context.input`   | Put `input: MyRequest` on the route.                            |
| `rule.required()` refuses `[]`    | Use `rule.present()`.                                           |
