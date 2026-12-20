# @getstrata/starter

The application generator for [Strata](https://github.com/EyK-26/strata/blob/main/README.md), a Laravel-inspired Bun and TypeScript framework. Requires Bun >=1.5.0, as do the applications it generates.

Use the short package name:

```bash
bunx create-strata my-app
```

This scoped package provides the same generator and also works directly:

```bash
bunx @getstrata/starter my-app
```

React apps use browser sessions. Add `--api-tokens` for external clients. Choose `--frontend=api` for a JSON API with opaque tokens. Use `--yes` for unattended generation. Public registration is opt-in with `--registration`. Both starters include MFA and verification.

For optional WebAuthn, use `--passkeys` on either frontend or run `bunx create-strata@<major> install:passkeys` in your project. [Passkey setup and recovery](https://github.com/EyK-26/strata/blob/main/docs/PASSKEYS.md).

From the project directory, `bunx create-strata@<major> install:api` adds external tokens to React, where `<major>` is the create-strata major recorded in `.strata/generator.json`; an installer from another major refuses to run. Use `install:oidc` or `install:saml` for browser sign-in and `install:scim` for provisioning. An installer adds the settings it introduces to `.env` with fresh local values and leaves existing lines alone. Review the diff, install dependencies and migrate.

Run `bunx @getstrata/starter@<target-release> upgrade:plan` in the project directory to print a command that generates a matching reference starter in a separate directory. See the [upgrade guide](https://github.com/EyK-26/strata/blob/main/docs/UPGRADING.md) for application and database changes.

```bash
bunx @getstrata/starter my-app --yes --frontend=react --docker
```

Use `--help` for supported flags. A target can be a project name or directory path, including `.` or another empty directory (for example a fresh clone of an empty repository). Existing files are never overwritten: a directory with content is refused. The database name is derived from the project name: lowercase, letters, digits and underscores, starting with a letter, never a PostgreSQL reserved word (`user` becomes `user_app`, `123app` becomes `app_123app`), and at most 63 bytes.

Generated apps contain model classes in `src/models`, named controllers in `src/http/controllers`, and explicit browser/API routes in `src/routes/web.ts` and `src/routes/api.ts`. Application configuration lives in `src/config/app.ts` and `src/bootstrap/createApp.ts`. Selected features determine the authentication routes, views, migrations, and integrations included.

Follow the generated README to configure the environment (`bun strata env:init` creates `.env` from `.env.example` when it is missing), start selected services, install dependencies, migrate, and run the app. Choices are recorded in `strata.layers.json`; `.strata/generator.json` records the generator version, the formatter and the generated file inventory. SAML is opt-in with `--saml` for React/cookie apps. Generated scripts include `test`, `db:migrate:test`, `format` and `format:check`; `--ci github` adds a GitHub Actions workflow that runs them on a PostgreSQL service. Use the project’s pinned Bun version.

See the [project README](https://github.com/EyK-26/strata/blob/main/README.md), [starter and layer options](https://github.com/EyK-26/strata/blob/main/docs/STARTER.md), [authentication](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md), [integrations](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md), and [production](https://github.com/EyK-26/strata/blob/main/docs/PRODUCTION.md).

Generated apps include an `AGENTS.md` tailored to their selected stack, with application feature workflows and validation guidance for AI coding agents.
