# @getstrata/framework

What an application imports from [Strata](https://github.com/EyK-26/strata/blob/main/README.md), a Laravel-inspired framework on Bun. Requires Bun >=1.5.0.

An application depends on this package and on `@getstrata/cli`:

```bash
bun add @getstrata/framework @getstrata/cli
```

```typescript
import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({ name: 'shop' });
```

There is no root export. Import from the path of the subsystem: `application`, `auth`, `config`,
`database`, `errors`, `http`, `listeners`, `logging`, `mail`, `migrations`, `model`, `queue`,
`react`, `routes`, `schedule`, `services`, `storage`, `testing` or `validation`.

The route names of an application are typed by augmenting `RouteRegistry` of
`@getstrata/framework/routes`.
