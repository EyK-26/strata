# Strata

Laravel-style structure for TypeScript on Bun: models, controllers, requests, policies,
migrations, jobs and React pages, with workspaces and accounts built in. It runs on
PostgreSQL 19 or newer, and Redis 8.12 or newer when you use it.

## Create an application

Install [Bun](https://bun.sh) and Docker, then:

```sh
bunx create-strata my-app --frontend react --docker --yes
cd my-app
docker compose up -d --wait
bun install
bun run db:migrate
bun run db:seed
bun run dev
```

Open the printed address and sign in as `demo@example.com` / `StrataDemo!ChangeMe`. Then follow
[getting started](docs/getting-started.md) to add your own resource.

## Guides

All [guides](docs/README.md) are one page each. Start with
[getting started](docs/getting-started.md), [routing](docs/routing.md),
[models](docs/models.md) and [testing](docs/testing.md). The import paths are listed in the
[API reference](docs/api-reference.md).

## Packages

Package version: **17.0.0** (this checkout; publication is tracked on npm).

| Package                | Purpose                                                 |
| ---------------------- | ------------------------------------------------------- |
| `@getstrata/framework` | What an application depends on, including `bun strata`. |
| `create-strata`        | The application generator, for `bunx`.                  |

## Contributing

This repository develops the framework. Build products in a generated application. Use the Bun
version in [.bun-version](.bun-version).

```sh
bun install
docker compose up -d postgres redis --wait
bunx playwright install chromium
bun run validate:host
```

Without services, `bun run validate:static`, `bun run test:tooling` and `bun run unit` run.
`scripts/with-host-env.sh bun run test:related` runs the tests that a change reaches (it needs the
services), and `bun run verify:packed` (after `bun run build:packages`) checks the packed framework.
The PostgreSQL volume creates its test databases once: `docker compose down -v` recreates it.
`CLAUDE.md` has the rules for changes.

`bun scripts/generate-api-reference.ts` writes the API reference.

To release, a maintainer runs `bun run bump <version> --notes "..."` and pushes to `main`. When CI
and Security pass, they tag that commit `v<version>` and push the tag. Do not put `[skip ci]` on that
commit.

MIT licensed.
