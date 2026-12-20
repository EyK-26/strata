# create-strata

Create a Laravel-inspired Bun and TypeScript application with [Strata](https://github.com/EyK-26/strata/blob/main/README.md). Requires Bun >=1.5.0, as do the applications it generates.

```bash
bunx create-strata my-app
```

The wizard derives sign-in from the frontend. Use `--yes` for unattended generation. Without a terminal, generation requires explicit consent through `--yes` or `--no-interactive`. Use `--version` to print the generator version.

```bash
bunx create-strata my-app --yes --frontend=react --docker
bunx create-strata service --yes --frontend=api
```

A target can be a project name or directory path, including `.` or another empty directory (for example a fresh clone of an empty repository). Existing files are never overwritten: a directory with content is refused. The database name is derived from the project name: lowercase, letters, digits and underscores, starting with a letter, never a PostgreSQL reserved word (`user` becomes `user_app`, `123app` becomes `app_123app`), and at most 63 bytes.

| Layer          | Choices                                                            |
| -------------- | ------------------------------------------------------------------ |
| Frontend       | `react` (default), `api`                                           |
| Authentication | React sessions, optional `--api-tokens`, or API-only opaque tokens |
| Tenancy        | `none`, `rls`                                                      |
| Cache          | `array`, `redis`                                                   |
| Queue          | `sync`, `redis`                                                    |
| Mail           | `log`, `smtp`                                                      |

Every app uses PostgreSQL. Every starter includes MFA and email verification. Use `--registration` for public signup. Optional features include SCIM, metrics, OAuth, billing, and webhooks. Availability depends on the selected layers. Docker Compose is optional: without it, point the generated database URLs at a PostgreSQL server you run. Adminer is an explicit selection. Run `bunx create-strata --help` for flags and defaults.

The CLI creates a private `.env` with fresh application keys. Review its service and provider credentials; `.env.example` keeps placeholders for reference. Do not copy it over your private keys.

For the example above:

```bash
cd my-app
docker compose up -d --wait --wait-timeout 180
bun install
bun run db:migrate
bun run dev
```

Other choices may need more services; follow the generated README. Apps use model classes in `src/models`, named actions in `src/http/controllers`, and route declarations in `src/routes/web.ts` and `src/routes/api.ts`.

The generated package.json includes the application-local `strata` CLI; `bun install` installs it. Run the generated `bun run` scripts or `bun strata <command>` from inside the app directory.

From a generated app, `bunx create-strata@<target-release> upgrade:plan` prints a command to generate a matching reference starter in a separate directory. Follow the [upgrade guide](https://github.com/EyK-26/strata/blob/main/docs/UPGRADING.md) for application and database changes.

`create-strata` and [`@getstrata/starter`](https://www.npmjs.com/package/@getstrata/starter) provide the same generator.

See the [project README](https://github.com/EyK-26/strata/blob/main/README.md), [starter guide](https://github.com/EyK-26/strata/blob/main/docs/STARTER.md), [authentication guide](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md), and [integration guide](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md).

Generated apps include an `AGENTS.md` tailored to their selected stack, with application feature workflows and validation guidance for AI coding agents.
