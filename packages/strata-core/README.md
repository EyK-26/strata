# @getstrata/core

Database models, HTTP utilities, authentication, queues, mail, storage, and security for [Strata](https://github.com/EyK-26/strata/blob/main/README.md) applications. Requires Bun >=1.4.4; tested on Bun 1.4.5.

Start an application with the generator:

```bash
bunx create-strata my-app
```

To add the runtime library to an existing project:

```bash
bun add @getstrata/core
```

Use focused public subpaths. Ordinary models extend `defineModel`; fields supply both runtime metadata and inferred attribute types:

```typescript
import { defineModel, field } from '@getstrata/core/database/model';

export class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), body: field.string() },
}) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}
```

Register the class with the application, then query through the current execution's `database.model(Note)`. Inside a transaction, use its supplied database session. Schema changes belong in migrations.

Other public APIs include `FormRequest` from `@getstrata/core/http/formRequest`, `Policy` from `@getstrata/core/auth/policy`, and response helpers from `@getstrata/core/http/response`. Framework reset hooks under `@getstrata/core/testing` are not an application test client. Keep application boot, explicit test environments and cleanup owned by your test harness.

See the [project README](https://github.com/EyK-26/strata/blob/main/README.md) and the guides for [databases](https://github.com/EyK-26/strata/blob/main/docs/DATABASE.md), [authentication](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md), [tenancy](https://github.com/EyK-26/strata/blob/main/docs/TENANCY.md), [queues](https://github.com/EyK-26/strata/blob/main/docs/QUEUES.md), [storage](https://github.com/EyK-26/strata/blob/main/docs/STORAGE.md), and [media](https://github.com/EyK-26/strata/blob/main/docs/MEDIA.md).

## Package build layout

Core uses one Bun build with ESM code splitting. Public entry filenames remain stable
(index.js and entries/<subpath>.js), and each subpath exposes its own API rather than
re-exporting the root package. Classes, opaque token brands and execution carriers share
one implementation across these paths and the package-private entries.

The complete dist directory is part of the published package. Its hashed chunks are
runtime dependencies: retain them when copying, deploying or repacking the package.
Declarations retain the published export-map paths and do not require repository aliases.
Optional SAML and disabled tracing integrations remain lazy; importing an unrelated
public entry does not install or activate them.

Run bun run build:framework and bun run verify:framework for the emitted graph, public
identities, optional-peer checks and cold installed-layout imports. The generated-app
verification additionally checks installed tarballs and TypeScript declarations.

Use the [ORM reference](https://github.com/EyK-26/strata/blob/main/docs/ORM-REFERENCE.md) for query, schema and relationship options, and the [public API catalog](https://github.com/EyK-26/strata/blob/main/docs/API-REFERENCE.md) for import paths. The installed declaration files provide complete generic signatures; no framework source checkout is required.
