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

Add it to a route or a `group` with `middleware: [requireVersion]`. It runs after the access checks of the route.

## Signed links

A `signed: true` route answers only a link that your app signed and that has not expired. `services.signedUrl()` makes one from the route's name and a lifetime in seconds. Name the route, then ask for its link:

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

The name and `params` are those of [`url()`](routing.md). Add `query: { format: 'pdf' }` for a query string; its values are strings or finite numbers, and it cannot set `expires`, `signature` or `_method`. The link starts with `APP_URL`, so it goes into a mail as it is, and jobs, listeners and commands make it the same way from their `services`.

The method and the path are signed with the query, so a changed `id` is refused, and so is a `DELETE` to the path of a `GET` link. A `HEAD` request counts as `GET`, and a route of several methods takes `GET` if it has it, else the first. To let a form post back to the page its link opened, name that page on the posting route: `signed: ['/invoices/:id']` also takes a `GET` link to that path, where `:id` is the posting route's own. Check the user's rights before you hand out a link: whoever has it can use it. Only a route that declares `signed` gets a link.

In a [workspace application](workspaces.md#work-outside-a-request), a link is bound to the workspace it was made in and leads to a host that serves it. Make it in a request, in `withWorkspace` or in a job with `tenantScope: "database"`.

The key is `SIGNED_URL_SECRET`, a long random value. An app with `auth` uses `SESSION_SECRET`, then `OAUTH_STATE_SECRET`, when it is not set.

## When something fails

| Symptom                                         | What to do                                                        |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| `returned a Product instance. Declare "output"` | Add `output` to the route.                                        |
| `returned a page: declare pagination: true.`    | Add `pagination: true`.                                           |
| `403` `Invalid or expired signed URL.`          | Make a new link.                                                  |
| `a bound model needs a policy`                  | Add `policy` to the route, see [authorization](authorization.md). |
| `is not declared signed: true.`                 | Add `signed: true` to the route.                                  |
| `A signed link is made inside a workspace`      | Use `withWorkspace` or `tenantScope: "database"`.                 |
| `No host is known to serve workspace`           | Set `tenants.subdomains`.                                         |
| `Signed routes need a signed URL key`           | Set `SIGNED_URL_SECRET`.                                          |
