# @getstrata/core

A part of [Strata](https://github.com/EyK-26/strata/blob/main/README.md) that
`@getstrata/framework` is built on. Requires Bun >=1.5.0.

An application does not list or import this package. It depends on the framework and the command
line:

```bash
bun add @getstrata/framework @getstrata/cli
```

Start a new application with the generator:

```bash
bunx create-strata my-app
```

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
