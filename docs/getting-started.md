# Getting started

Build a running application with your own resource.

You need [Bun](https://bun.sh) 1.5.0 or newer and Docker. Without Docker, you need a PostgreSQL 19
server or newer.

## Create the application

```sh
bunx create-strata my-app --frontend react --yes
cd my-app
docker compose up -d --wait
bun install
bun run db:migrate
bun run db:seed
bun run dev
```

Choose other parts when you create it: `--tenancy rls`, `--cache redis`, `--queue redis`,
`--mail smtp`, `--registration`, or `--frontend api`. `bunx create-strata --help` lists all.
Without `--yes` it asks for the directory, the frontend and workspaces, unless a flag set them.

Open <http://localhost:3000>. `db:seed` created a member you can sign in with:
`demo@example.com`, password `StrataDemo!ChangeMe`.

## Add a resource

Leave `bun run dev` running. In a second terminal, in `my-app`:

```sh
bun strata make:resource Product --crud --web --fields="name:string,price:decimal" --allow=users
bun run db:migrate
```

This writes a model, a migration, validation classes, a policy, controllers, pages, a test and the
routes: pages under `/products` and a JSON API under `/api/v1/products`.

`--allow=users` lets every signed-in user work with products (with workspaces: every member).
Then open <http://localhost:3000/products> and sign in. Create a product, edit it and delete it. The
server restarts when you save a file.

## Test it

The generated test already covers your policy:

```sh
bun run db:migrate:test
bun run test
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
