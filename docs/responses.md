# Responses and middleware

## Shape the JSON with `output`

A model is never sent as it is. An API route that returns records declares `output`, a resource that lists each field:

```ts
// src/http/resources/ProductSummary.ts
import { defineJsonResource, serializeDate } from '@getstrata/framework/http';

import type { Product } from '../../models/Product.ts';

export const toProductSummary = defineJsonResource<Product>()({
	id: { schema: { type: 'integer' }, read: (product) => product.id },
	name: { schema: { type: 'string' }, read: (product) => product.get('name') },
	createdAt: {
		schema: { type: 'string', format: 'date-time' },
		read: (product) => serializeDate(product.get('created_at')),
	},
});
```

```ts
// src/routes/api.ts
import { defineRoutes, get } from '@getstrata/framework/routes';

import { toProductSummary } from '../http/resources/ProductSummary.ts';
import { Product } from '../models/Product.ts';

export default defineRoutes({
	catalog: get('/catalog', ({ page }) => Product.query().paginate(page), {
		output: toProductSummary,
		pagination: true,
	}),
	latest: get('/latest', () => Product.query().orderByDesc('id').limit(5).get(), {
		output: [toProductSummary],
	}),
	item: get('/catalog/:id', ({ record }) => record, {
		model: Product,
		policy: { resource: 'products', action: 'view' },
		auth: 'required',
		output: toProductSummary,
	}),
});
```

| The handler returns   | Declare                                   |
| --------------------- | ----------------------------------------- |
| One record            | `output: resource`                        |
| A list                | `output: [resource]`                      |
| A `paginate()` result | `output: resource` and `pagination: true` |
| Plain data            | Nothing.                                  |

`read` gets the record and returns the value. `schema` describes it in OpenAPI. Add `when: (record) => ...` to send a field only sometimes. The resource works on any object, not only models. `bun strata make:resource Name` writes one. A returned `Response` is sent as it is.

## Errors

Throw an error from `@getstrata/framework/errors`:

| Error                                         | Status | `code`                |
| --------------------------------------------- | ------ | --------------------- |
| `BadRequestError`                             | 400    | `bad_request`         |
| `UnauthorizedError`                           | 401    | `unauthorized`        |
| `ForbiddenError`                              | 403    | `forbidden`           |
| `NotFoundError`, `RecordNotFoundError`        | 404    | `not_found`           |
| `ConflictError`                               | 409    | `conflict`            |
| `PreconditionFailedError`                     | 412    | `precondition_failed` |
| `PayloadTooLargeError`                        | 413    | `payload_too_large`   |
| `ValidationError`, `UnprocessableEntityError` | 422    | `validation_failed`   |

Message, code and details are optional: `new ConflictError('Already archived.', 'already_archived')`. A `ValidationError` takes messages by field before the code. `HttpError` takes any status first. A failed statement is a `PersistenceError`: a taken unique value answers [422 or 409](validation.md), no connection 503. Anything else answers 500 with `internal_error`; only the log has its message.

## Export rows as a file

A request's queries end when the handler returns. Read the rows first, in `lazy()` batches, and answer with the parts:

```ts
// src/http/controllers/ProductExportController.ts
import { Product } from '../../models/Product.ts';

export class ProductExportController {
	async show() {
		const parts: string[] = [];
		for await (const product of Product.query().lazy()) {
			parts.push(`${JSON.stringify({ id: product.id, name: product.get('name') })}\n`);
		}
		return new Response(new Blob(parts), {
			headers: {
				'Content-Type': 'application/x-ndjson',
				'Content-Disposition': 'attachment; filename="products.ndjson"',
			},
		});
	}
}
```

The file is held in memory. Write a larger one to [storage](storage.md) in a job and send a link.

## Headers and cookies

Return a `Response` to set them yourself:

```ts
// src/http/controllers/ThemeController.ts
import type { Context } from '@getstrata/framework/routes';

export class ThemeController {
	show({ request }: Context) {
		const cookies = new Bun.CookieMap(request.headers.get('cookie') ?? '');
		const theme = cookies.get('theme') ?? 'light';
		const cookie = new Bun.Cookie('theme', theme, {
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax',
			maxAge: 31_536_000,
		});
		return Response.json({ theme }, { headers: { 'Set-Cookie': cookie.serialize() } });
	}
}
```

Anyone can change a cookie. Do not trust its value for access.

## Middleware

A `Middleware` runs around a route. It returns its own response, or calls `next()`:

```ts
// src/http/middleware/requireVersion.ts
import type { Middleware } from '@getstrata/framework/http';

export const requireVersion: Middleware = async (request, next) => {
	if (!request.headers.get('x-api-version')) {
		return Response.json({ error: 'Send x-api-version.' }, { status: 400 });
	}
	const response = await next();
	const headers = new Headers(response.headers);
	headers.set('x-served-by', 'shop');
	return new Response(response.body, { status: response.status, headers });
};
```

Add it to a route or a `group` with `middleware: [requireVersion]`. It runs after the route's access checks.

## Signed links

A `signed: true` route answers only a link your app signed that has not expired. `services.signedUrl()` makes one from the route's name:

```ts
// src/routes/api.ts
import { defineRoutes, get } from '@getstrata/framework/routes';

import { InvoiceController } from '../http/controllers/InvoiceController.ts';

export default defineRoutes({
	link: get('/invoices/link', [InvoiceController, 'link'], { auth: 'required' }),
	download: get('/invoices/:id/download', [InvoiceController, 'download'], { signed: true }),
});
```

```ts
// src/http/controllers/InvoiceController.ts
import type { ModuleServices } from '@getstrata/framework/application';

export class InvoiceController {
	constructor(private readonly services: ModuleServices) {}

	async link() {
		// Load the invoice and check that this user may see it.
		const url = await this.services.signedUrl('api.download', {
			params: { id: 7 },
			expiresIn: 900,
		});

		return { url };
	}

	download({ params }: { params: Readonly<Record<string, string>> }) {
		return new Response(`Invoice ${params.id}`);
	}
}
```

The name and `params` are those of [`url()`](routing.md). `query: { format: 'pdf' }` adds strings or finite numbers, but not `expires`, `signature` or `_method`. The link starts with `APP_URL`, and jobs, listeners and commands make it the same way.

The method, path and query are signed: a changed `id` is refused, and so is a `DELETE` to the path of a `GET` link. `HEAD` counts as `GET`, and a route of several methods takes `GET` if it has it, else the first. A form can post back to the page its link opened: on the posting route, `signed: ['/invoices/:id']` also takes a `GET` link to that path, with the route's own `:id`. Check the user's rights before you hand out a link: whoever has it can use it.

In a [workspace application](workspaces.md#work-outside-a-request), a link is bound to the workspace it was made in and leads to a host that serves it. Make it in a request, `withWorkspace` or a job with `workspaceScope: "database"`.

The key is `SIGNED_URL_SECRET`, a long random value. Without it, an app with `auth` uses `SESSION_SECRET`, then `OAUTH_STATE_SECRET`.

## Links in mail

A handler's own `url` gives a path. `services.url()` gives the absolute link a mail needs, and takes `params` and `query` as `signedUrl` does. `home` is a page of `src/routes/web.ts`:

```ts
// src/jobs/InvoiceReady.ts
import { defineJob } from '@getstrata/framework/queue';

export default defineJob({
	name: 'invoice-ready',
	async handle(payload: { email: string; invoice: number }, { signal }, { mail, url }) {
		signal.throwIfAborted();

		const link = await url('home', { query: { invoice: payload.invoice } });

		await mail.send({ to: payload.email, subject: 'Your invoice', body: link });
	},
});
```

In a workspace application, such a job also needs `workspaceScope: 'database'`.

## When something fails

| Symptom                                         | What to do                                                        |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| `returned a Product instance. Declare "output"` | Add `output` to the route.                                        |
| `returned a page: declare pagination: true.`    | Add `pagination: true`.                                           |
| `403` `Invalid or expired signed URL.`          | Make a new link.                                                  |
| `a bound model needs a policy`                  | Add `policy` to the route, see [authorization](authorization.md). |
| `is not declared signed: true.`                 | Add `signed: true` to the route.                                  |
| `A link is made inside a workspace`             | Use `withWorkspace` or `workspaceScope: "database"`.              |
| `No host is known to serve workspace`           | Set `workspaces.subdomains`.                                      |
| `Signed routes need a signed URL key`           | Set `SIGNED_URL_SECRET`.                                          |
