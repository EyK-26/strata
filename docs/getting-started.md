# Getting started

Build a running application with your own resource.

You need [Bun](https://bun.sh) 1.5.0 or newer and Docker. Without Docker, you need a PostgreSQL 19
server or newer.

## Create the application

```sh
bunx create-strata my-app --frontend react --docker --yes
cd my-app
docker compose up -d --wait
bun install
bun run db:migrate
bun run db:seed
bun run dev
```

Open <http://localhost:3000>. `db:seed` created a member you can sign in with:
`demo@example.com`, password `StrataDemo!ChangeMe`.

## Add a resource

Leave `bun run dev` running. In a second terminal, in `my-app`:

```sh
bun strata make:resource Product --crud --web --fields="name:string,price:decimal"
bun run db:migrate
```

This writes a model, a migration, validation classes, a policy, controllers, pages, a test and the
routes: pages under `/products` and a JSON API under `/api/v1/products`.

## Allow your users

The new policy allows administrators only. Replace `src/policies/ProductPolicy.ts` to allow every
signed-in user:

```ts
// src/policies/ProductPolicy.ts
import { type AuthUser, Policy } from '@getstrata/framework/auth';

/** Every signed-in user may work with products. */
export default class ProductPolicy extends Policy {
	override viewAny(user: AuthUser | null) {
		return user !== null;
	}

	override view(user: AuthUser | null, _product: unknown) {
		return user !== null;
	}

	override create(user: AuthUser | null) {
		return user !== null;
	}

	override update(user: AuthUser | null, _product: unknown) {
		return user !== null;
	}

	override delete(user: AuthUser | null, _product: unknown) {
		return user !== null;
	}
}
```

Open <http://localhost:3000/products> and sign in. Create a product, edit it and delete it. The
server restarts when you save a file.

## Test it

The generated test expects a member to be refused. Replace it:

```ts
// tests/feature/ProductResource.test.ts
import { test } from 'bun:test';

import { useApplication } from '@getstrata/framework/testing';

const app = useApplication();

test('a signed-in user creates a product', async () => {
	const product = { name: 'Lamp', price: '19.90' };

	(await app.post('api.products.store', product)).assertUnauthorized();

	const client = app.actingAs(await app.user());

	(await client.post('api.products.store', {})).assertInvalid('name', 'price');
	(await client.post('api.products.store', product)).assertCreated();
	await app.assertDatabaseHas('products', { name: 'Lamp' });
});
```

```sh
bun run db:migrate:test
bun test
```

Tests use their own database, so your development data stays.

## Where things are

| Path                    | What you put there                       |
| ----------------------- | ---------------------------------------- |
| `src/routes/web.ts`     | Pages and form posts                     |
| `src/routes/api.ts`     | JSON endpoints                           |
| `src/http/controllers/` | The code behind a route                  |
| `src/http/requests/`    | [Validation](validation.md)              |
| `src/models/`           | [Models](models.md)                      |
| `src/policies/`         | [Who may do what](authorization.md)      |
| `src/db/migrations/`    | [Schema changes](migrations.md)          |
| `resources/js/pages/`   | [React pages](pages.md)                  |
| `.env`                  | Settings and secrets. Keep it out of Git |

## When something fails

| Message                                         | What to do                                                                                      |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `The database schema is behind the application` | Run `bun run db:migrate`.                                                                       |
| Port 5432 is already in use                     | Set `POSTGRES_PORT=5433` in the shell before `docker compose up` and change the port in `.env`. |
| `Cannot listen on 127.0.0.1:3000`               | Set `PORT` and `APP_URL` in `.env` to a free port.                                              |
| `/products` answers 403                         | The policy refuses your user. Edit `src/policies/ProductPolicy.ts`.                             |

Run `bun strata doctor` to check settings and services at once.

## Next

[Application](application.md), [routing](routing.md), [sign-in](auth.md),
[deployment](deployment.md). All pages are in the [index](README.md).
