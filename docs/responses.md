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

A `signed: true` route answers only a link that your app signed and that has not expired. Set `SIGNED_URL_SECRET` to a long random value.

```ts
// src/http/controllers/InvoiceController.ts
import type { ModuleServices } from '@getstrata/framework/application';
import { temporarySignedUrl } from '@getstrata/framework/http';
import { ENVIRONMENT_TOKEN } from '@getstrata/framework/services';

export class InvoiceController {
	constructor(private readonly services: ModuleServices) {}

	link() {
		// Load the invoice and check that this user may see it.
		const secret = this.services.resolve(ENVIRONMENT_TOKEN).SIGNED_URL_SECRET ?? '';
		return { url: temporarySignedUrl('/api/v1/invoices/download', 900, { id: 7 }, secret) };
	}

	download({ request }: { request: Request }) {
		return new Response(`Invoice ${new URL(request.url).searchParams.get('id')}`);
	}
}
```

```ts
// src/routes/api.ts
import { defineRoutes, get } from '@getstrata/framework/routes';

import { InvoiceController } from '../http/controllers/InvoiceController.ts';

export default defineRoutes({
	link: get('/invoices/link', [InvoiceController, 'link'], { auth: 'required' }),
	download: get('/invoices/download', [InvoiceController, 'download'], { signed: true }),
});
```

The path is signed with its query, so a changed `id` is refused. Check the user's rights before you hand out a link: whoever has it can use it. The result is a path; put `APP_URL` before it in an email.

## When something fails

| Symptom                                         | What to do                                                        |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| `returned a Product instance. Declare "output"` | Add `output` to the route.                                        |
| `returned a page: declare pagination: true.`    | Add `pagination: true`.                                           |
| `403` `Invalid or expired signed URL.`          | Make a new link. Sign the exact path of the route.                |
| `a bound model needs a policy`                  | Add `policy` to the route, see [authorization](authorization.md). |
| `Explicit signed URL secret is required.`       | Set `SIGNED_URL_SECRET`. The app can start without it.            |
| `Signed routes need a signed URL key`           | Set `SIGNED_URL_SECRET`.                                          |
