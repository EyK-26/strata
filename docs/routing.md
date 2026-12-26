# Routing

`src/routes/web.ts` holds pages, `src/routes/api.ts` holds JSON endpoints under `/api/v1`.

```ts
// src/routes/api.ts
import { defineRoutes, get, group, post, resource } from '@getstrata/framework/routes';

import { ProductController } from '../http/controllers/ProductController.ts';
import StoreProductRequest from '../http/requests/StoreProductRequest.ts';
import UpdateProductRequest from '../http/requests/UpdateProductRequest.ts';
import { toProductResource } from '../http/resources/ProductResource.ts';
import { Product } from '../models/Product.ts';

export default defineRoutes({
	products: resource('/products', ProductController, {
		model: Product,
		input: { store: StoreProductRequest, update: UpdateProductRequest },
		output: toProductResource,
	}),
	version: get('/version', () => ({ version: 1 })),
	reports: group(
		{ prefix: '/reports', auth: 'verified' },
		{ rebuild: post('/rebuild', () => ({ started: true })) },
	),
});
```

The key names the route: `api.version`, `api.reports.rebuild`, `api.products.show`. A web
route has no prefix: `home`, `products.index`. Use the name with `url()`, `route()`, `useForm`
and `bun strata route:show`. `bun strata route:list` lists every route.

The verbs are `get`, `post`, `put`, `patch`, `del` and `match(['GET', 'POST'], ...)`. A path
parameter is written `:id`. A path is exact, including a trailing slash.

A route key may hold dots (`'tickets.show'`); two declarations with one name stop the boot.

## Controllers

A handler is a function, or `[Controller, 'method']`. The controller is created once and gets the
[services](application.md#services). Each method receives the request context. Name what you use
in its type:

```ts
// src/http/controllers/SearchController.ts
import type { Context } from '@getstrata/framework/routes';

import { Product } from '../../models/Product.ts';

export class SearchController {
	async show({ params }: Context) {
		const found = await Product.where({ name: String(params.term) }).get();
		return found.map((product) => ({ id: product.get('id'), name: product.get('name') }));
	}
}
```

The context has `request`, `params`, `input` (validated body), `query`, `record`, `parent`,
`page`, `user`, `visitor` (`null` for a guest), `tenant`, `database`, `url` and `authorize()`.

An API handler returns plain data, or models when the route has an `output` that shapes them. A
web handler returns `view(Page, data)` for a [page](pages.md), `redirect(path)` or a `Response`.
See [responses and middleware](responses.md) for `output`, headers, cookies, middleware and signed
links.

## Resources

`resource` declares `index`, `store`, `show`, `update` and `destroy`, and `create` and `edit`
when the controller has them. Each needs sign-in and asks the [policy](authorization.md).
`show`, `update` and `destroy` receive `record`, already loaded, or answer 404.

| Option                | What it does                                                           |
| --------------------- | ---------------------------------------------------------------------- |
| `model`               | Required. The records of this resource.                                |
| `input`               | `{ store, update }` [request classes](validation.md).                  |
| `output`              | What each record looks like in JSON.                                   |
| `query`               | A query class for `index`.                                             |
| `only`                | The actions to declare.                                                |
| `routes`              | Extra actions, such as `{ archive: post('/:id/archive', 'archive') }`. |
| `actions`             | Options per action, such as `{ destroy: { passwordConfirm: true } }`.  |
| `parent`              | Nest under another model.                                              |
| `key`                 | Look records up by another column, such as `'slug'`.                   |
| `auth`                | `'verified'` also requires a verified email.                           |
| `requireIfMatch`      | Refuse updates and deletes without `If-Match`.                         |
| `policy`, `abilities` | Other names than the last path segment.                                |

### Nested resources

`resource('/products/:product/reviews', ReviewController, { model: Review, parent: Product })`
loads the product, asks its policy `view`, and answers 404 when either fails. `show`, `update`
and `destroy` also check that the review belongs to it. **You scope `index` and `store`**:

```ts fragment
index({ parent, page }: Context<{ parent: Product }>) {
	return Review.query().where({ product_id: parent.id }).paginate(page);
}
store({ parent, input }: Context<{ parent: Product; input: typeof StoreReviewRequest }>) {
	return Review.create(input, { product_id: parent.id });
}
```

## One record on your own route

`model` binds the record named by the path parameter. `policy` decides:

```ts
// src/routes/web.ts
import { defineRoutes, get } from '@getstrata/framework/routes';

import { Product } from '../models/Product.ts';

export default defineRoutes({
	export: get('/products/:id/export', ({ record }) => new Response(String(record.get('name'))), {
		model: Product,
		policy: { resource: 'products', action: 'view' },
		auth: 'required',
	}),
});
```

## Access options

A route or a `group` takes these:

| Option                    | Who gets in                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `auth: 'required'`        | Signed-in users.                                                                     |
| `auth: 'verified'`        | Signed-in users with a verified email.                                               |
| `auth: 'guest'`           | Signed-out visitors.                                                                 |
| `auth: 'public-read'`     | Anyone, when `FEATURE_PUBLIC_READS=true`.                                            |
| `admin: true`             | Platform administrators.                                                             |
| `ability`, `tokenAbility` | See [abilities](authorization.md#abilities).                                         |
| `passwordConfirm: true`   | Users who confirmed their password recently.                                         |
| `signed: true`            | [Signed links](responses.md#signed-links).                                           |
| `csrf: 'exempt'`          | Skips the CSRF check. Only for calls that prove themselves, such as signed webhooks. |

A route without `auth` is open to everyone. Answers that need sign-in are sent
`Cache-Control: private, no-store`.

`asset('/terms', Bun.file('terms.pdf'))` serves a file, folder or `Response` as it is: without
sign-in, security headers or limits. Put only public content there.

## Limits

API routes take `RATE_LIMIT_PER_MINUTE` requests (120) per caller, method and route. Name your
own limit in `defineApplication` and use it on a route:

```ts
import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({
	name: 'shop',
	throttles: { exports: { maxAttempts: 5, decaySeconds: 60 } },
});
```

```ts
// src/routes/api.ts
import { defineRoutes, get } from '@getstrata/framework/routes';

export default defineRoutes({
	export: get('/export', () => ({ started: true }), { throttle: 'exports' }),
});
```

A request body is limited to 1 MiB (`MAX_REQUEST_BODY_BYTES`). For an upload route, set
`request: { maxBodyBytes: 5_000_000 }`. A handler has 9 seconds to start its response; set
`request: { deadlineMs: 30_000 }` for slow ones.

## More options

| Option            | What it does                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------- |
| `input`, `query`  | Validate the body or query before the handler.                                               |
| `output`          | Shape the JSON; `pagination: true` wraps a page as `{ data, meta }`.                         |
| `etag: true`      | Send an `ETag` for the record. A write with `If-Match` fails with 412 when stale.            |
| `cache: { tags }` | Keep a `GET` answer per visitor until a tagged model changes. Declare `policy` on the route. |
| `status`          | The success status.                                                                          |
| `middleware`      | Your own `Middleware` functions.                                                             |

## Errors

Throw an error from `@getstrata/framework/errors`, such as `NotFoundError` or
`new ConflictError('Already archived.', undefined, 'already_archived')`. JSON errors look like
`{ "error": "...", "code": "..." }`. Decide in a client by `code`: `unauthorized`,
`forbidden`, `not_found`, `validation_failed` (with `details`), `conflict`,
`precondition_failed`, `too_many_requests` or `internal_error`. Browsers get the pages in
`resources/js/pages/errors/`.

With `APP_ENV=local`, a server error shows its message and stack in the browser. The server then
listens on `127.0.0.1` only. `HOST=0.0.0.0` opens it, so do that only on a network you trust.

## When something fails

| Symptom                            | What to do                                                |
| ---------------------------------- | --------------------------------------------------------- |
| `403` with `csrf_token_mismatch`   | Send the CSRF token, see [sign-in](auth.md#json-clients). |
| `403` with `token_ability_missing` | Give the token the ability.                               |
| `405`                              | The path exists for another method.                       |
| `413`                              | Raise the route's `maxBodyBytes`.                         |
| `504`                              | Make the handler faster, or raise `deadlineMs`.           |
