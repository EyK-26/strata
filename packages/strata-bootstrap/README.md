# @getstrata/bootstrap

Application startup, HTTP route composition, service configuration, and resource cleanup for [Strata](https://github.com/EyK-26/strata/blob/main/README.md). Requires Bun >=1.5.0.

The generator configures this package for you:

```bash
bunx create-strata my-app
```

For an existing application:

```bash
bun add @getstrata/bootstrap @getstrata/core
```

`defineApplication` from `@getstrata/bootstrap/application` describes the application, which
`src/app.ts` exports by default:

```typescript
import { defineApplication } from '@getstrata/bootstrap/application';

export default defineApplication({ name: 'shop' });
```

`strata start` serves it, `bootApplication(app)` boots it in a script and `useApplication()`
boots it in a test. Models, policies, jobs, listeners, commands, modules and services are
[discovered](https://github.com/EyK-26/strata/blob/main/docs/DISCOVERY.md) under `src`.

Routes are `defineRoutes({...})` values in `src/routes/web.ts` and `src/routes/api.ts`, built with `get`, `post`, `resource`, `group` and the other builders of `@getstrata/bootstrap/routes`. Access rules are declared on the route. A controller is constructed once with the application's services, and each action receives the request context. Modules declare `routes` and `webRoutes` the same way. Testing helpers live on `@getstrata/bootstrap/testing`.

See the [project README](https://github.com/EyK-26/strata/blob/main/README.md), [starter guide](https://github.com/EyK-26/strata/blob/main/docs/STARTER.md), [authentication guide](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md), and [production guide](https://github.com/EyK-26/strata/blob/main/docs/PRODUCTION.md).
