# Infrastructure discovery

Discovery loads trusted application code at startup. Jobs and listeners now use awaited ESM imports rather than synchronous `require`. Provider startup awaits discovery before admitting HTTP traffic or starting a worker. Listener discovery collects inert service and model effect declarations before application construction; it does not run callbacks.

## Files and exports

Every discoverer accepts an options object with `directory`, `exclude` and a typed `manifest`;
`discoverJobs` takes the job registry first (`discoverJobs(registry, options)`).
An explicit list, including `[]`, takes precedence and disables filesystem scanning. Non-array
manifests reject. Module discovery requires an explicit source; job, listener and low-level model
helpers retain their documented default directories.

Job and listener directories default to `process.cwd()/src/jobs` and `process.cwd()/src/listeners`. An absent root is optional. Other filesystem and import failures propagate. Scanning is recursive, follows deterministic lexical filename order, and ignores symlinks. Extensions are `.ts`, `.js`, `.mts` and `.mjs`; declaration, test and spec files are excluded. `index` and `register` files with these extensions are excluded to avoid importing startup orchestrators that await discovery themselves. Use `exclude` for other helper files or folders: basenames apply at any depth, relative paths apply from the selected root and use `/` separators. Imports retain their native ESM caching semantics.

A job file exports a class with a nonempty static `jobName` and a `handle` method. Framework `Job` subclasses may implement `handle` as an instance arrow field. Default and named job-class exports are supported, including re-exports. Aliases of the same class are registered once. Unrelated named helper exports are ignored when the file has a valid job export. A malformed default, a malformed named export declaring `jobName`, or a file with no job exports fails visibly. Legacy Bun CommonJS `{ default: JobClass }` remains accepted. Each attempt constructs a discovered class with the application's read-only services as its only constructor argument (see [application services in jobs](QUEUES.md#application-services-in-jobs)). For other constructors, use a factory manifest entry `{ name, create(services) }` or register an explicit factory, which receives the same services, in the application-owned `JobRegistry` before discovery.

Distinct discovered classes/factories sharing a job name fail before any registration from that batch, including across independent discovery sources using the same registry. A factory already registered explicitly takes precedence over discovery. This preserves application-owned DI factories and default framework registrations. Do not mutate the registry while discovering. Module imports can have side effects; batch validation does not roll those back. Keep import-time business effects out of infrastructure modules.

For ordinary declarations, use `defineModelListener` or `defineEventListener` from
`@getstrata/bootstrap/discoverListeners`. These helpers retain explicit ownership
and accept [named service dependencies](application-providers.md#injecting-services-into-handlers).

Listener files default-export a `ListenerDeclarations` object with own array-valued `services` and `modelEffects` fields. Default re-exports and legacy CommonJS wrappers are supported; use an explicit manifest for declarations without a default export. Aliases of the same object are returned once. On each model, repeated registrations of the same observer token run once. A model effect token runs once per matching mutation and phase, in first-registration order. Separate tokens with the same display name remain independent. Discovery freezes copies of the declaration arrays and result array. Registrar callbacks and malformed exports are rejected. Assemble the returned services and model effects into the application's database bindings before opening runtime resources; discovery itself does not register listeners or own their cleanup.

`defineEventListener(event, (payload, signal) => ...)` supplies an abort signal as the second callback argument. The declaration with named dependencies receives the same signal in `context.signal`. It follows application shutdown and any signal passed to `dispatch(event, payload, signal)`. Shutdown unsubscribes both forms and waits for admitted deliveries to settle within the application shutdown budget. Listeners can pass the signal to cancellable I/O. Dispatch reports listener failures to its caller in an `AggregateError`.

Module discovery requires a directory or a manifest. `defineApp` keeps the result
and runs the modules' providers in every boot. A filesystem module occupies one
immediate child folder with a single `index.ts`, `index.js`, `index.mts` or `index.mjs`.
The entrypoint default-exports its `AppModule`. Folders without an entrypoint are
ignored. An ambiguous entrypoint, malformed declaration or duplicate module name
fails startup. `exclude` skips child folder names before importing any code.
A module's `abilities` lists individual names under `admin` and `member`, and
under `workspace.admin` and `workspace.owner` for workspace roles. An application
with workspace grants refuses module `admin` grants at boot. Module `order` sorts
ascending with default 100. Lexical folder order or manifest order breaks ties.
Module providers keep the register-all/boot-all lifecycle.

## Awaited startup

```ts
import { registerDefaultJobs } from '@getstrata/bootstrap';
import { discoverJobs } from '@getstrata/bootstrap/discoverJobs';
import { discoverListeners } from '@getstrata/bootstrap/discoverListeners';
import { createProductionQueue, type QueueServices } from '@getstrata/core/queue/createAppQueue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

async function assembleQueue(
	driver: 'sync' | 'redis',
	redisUrl: string | undefined,
	failedJobs: QueueServices,
) {
	const registry = new JobRegistry();
	registerDefaultJobs(registry);
	await discoverJobs(registry);
	return { registry, queue: createProductionQueue(driver, { redisUrl, failedJobs, registry }) };
}

const declarations = await discoverListeners();
const listenerServices = declarations.flatMap((entry) => entry.services);
const listenerEffects = declarations.flatMap((entry) => entry.modelEffects);
// Include these in the application's database bindings before runtime construction.
```

Await job discovery before constructing the queue. `createProductionQueue` requires the same owned registry and has no `registerJobs` callback. Queue producers and workers must use registries with matching job names and factories; do not share a mutable registry across independent applications.

Job discovery shares pending/successful loads only within the supplied registry; failures are evicted for retry. Listener discovery performs a fresh collection on each call and has no shared discovery cache. Native ESM caching still applies to imported modules: this is startup discovery, not a hot-reload or cache-busting API. Retain the collected declarations for application assembly.

## Explicit manifests and bundles

```ts
import { discoverJobs } from '@getstrata/bootstrap/discoverJobs';
import { discoverListeners } from '@getstrata/bootstrap/discoverListeners';
import { ensureModulesLoaded } from '@getstrata/bootstrap/discoverModules';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

import NotificationJob from './jobs/NotificationJob.ts';
import notificationDeclarations from './listeners/notifications.ts';
import commerceModule from './modules/commerce/index.ts';

const modules = await ensureModulesLoaded({ manifest: [commerceModule] });
const registry = new JobRegistry();
await discoverJobs(registry, {
	manifest: [NotificationJob],
});
const declarations = await discoverListeners({ manifest: [notificationDeclarations] });
```

Use static imports so the bundler includes modules. Factory closures retain application DI decisions and are not invoked during discovery. A factory must return a valid job when the worker invokes it. `defineApp` runs this for each boot (see [application-owned discovery](#application-owned-discovery)); for a custom `createApplication` composition, pass job manifests to discovery with the owned registry and assemble listener declarations once into the application graph. A manifest bypasses filesystem scanning. For repeated module loads within one application, use `const discovery = createModuleDiscovery(options)` and `await discovery.load()`. This owner captures the source directory, manifest array and exclusions, shares one pending/successful result, and evicts failed attempts for retry. Independent owners never mutate each other’s results. One-shot `ensureModulesLoaded(options)` has no shared cache.

## Application-owned discovery

`defineApp` accepts typed lists through `discovery`:

```ts
defineApp({
	// Other application choices, including the explicit models list.
	...application,
	discovery: {
		modules: [commerceModule],
		jobs: [NotificationJob],
		listeners: [notificationDeclarations],
	},
});
```

Statically import these entries in the application so a bundler includes them. Each supplied
list independently replaces that category's directory scan. Use all three empty arrays for
an application with no discovered business modules, jobs or listeners; framework default jobs
remain registered. The arrays are copied when the application is defined. Omitted categories
continue to scan their configured directories, so a fully bundled application must specify
each category. The starter's ordinary filesystem-based defaults remain available; applications
choosing bundled delivery supply their own static lists.

Under `discovery`, set `excludeModules: ['reports']` to exclude a named child
folder when using directory discovery. The `loadAppModules()` returned by
`defineApp` exposes the same module list to command discovery without starting
the app. Declare jobs, listeners and durable listeners in the module; the host
combines them with its existing registries. A module's `schedule(schedule)`
adds tasks to the application schedule used by `schedule:list` and `schedule:run`.

## Public signatures

`discoverJobs(registry, options)` returns `Promise<string[]>`;
`discoverListeners(options)` returns `Promise<readonly ListenerDeclarations[]>`;
`discoverModels(options)` returns `Promise<AnyModelDefinition[]>`.
Await discovery during startup; malformed declarations fail startup.

The low-level model helper now takes `{ directory, exclude, manifest }` rather than positional
directory/options arguments. It uses the same deterministic scanner as jobs and listeners,
skipping test/spec/declaration/orchestration files and treating an absent root as empty.
Imported modules expose immutable model definitions; definitions supplied explicitly are
validated and deduplicated by identity. Import failures name the file and retain their cause.
Module discovery uses `directory` instead of `modulesDir`.

Ordinary authored model classes remain explicit in the application's `models` list.
See [database authoring](DATABASE.md).
