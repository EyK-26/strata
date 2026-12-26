# Application and execution ownership

An application is defined with `defineApplication` from
`@getstrata/framework/application` and owns everything it opens.

Construction validates declarations without opening resources. A boot initializes
application services. Each request, job, delivery, command and task runs as an owned execution with its own
identity and cancellation. `stop()` closes admission, drains work and
releases resources in dependency order. An application cannot restart after stopping.

## Services and providers

Use `createServiceToken`, `service` and `valueService` from `@getstrata/framework/services`.
Import a token constant where needed; recreating its diagnostic name does not recreate
its identity. Factories declare their dependencies explicitly:

- Services may retain stable configuration and infrastructure capabilities.
- Controllers receive narrow capabilities. Resolve dependencies in composition code;
  do not pass the container into business code.
- See [application services](application-providers.md).

The service graph validates missing dependencies, duplicates and cycles before factories
run. Treat configuration as an immutable startup snapshot. Read environment variables in
composition, not on every request.

## Persistence, tasks and cleanup

Static model queries use the business database selected for the current execution.
HTTP business handlers, ordinary `app.invoke` callbacks, scheduled application
tasks, queue attempts without tenancy, and durable listeners without tenancy get
this selection automatically. In an RLS application, static tenant queries begin
once the tenant policy has been applied. This includes HTTP business handlers,
`schedule.forEachTenant` callbacks, tenant outbox listeners, and the tenant database
scope of a job.

When a transaction starts, static models follow that transaction and its savepoints.

The selection ends with its callback. A separate persistence invocation starts with
its own database authority and uses the application-wide cache until it enters a
tenant scope. An envelope tenant ID alone never imports resolved tenant metadata
from the caller, even when both IDs match. Identifier policy, operations connections, after-commit callbacks
and resource disposal receive no implicit business-model selection.
After-commit effects and cache invalidation must not fire on rollback. See
[database sessions](DATABASE-SESSIONS.md) and [database usage](DATABASE.md).

Resource acquisition records ownership before opening the resource. Adapters must
report whether failed acquisition cleaned up, acquired nothing or left an unknown
obligation. A thrown error alone is not proof of cleanup. Use the owned task/resource
APIs for child work; do not detach asynchronous operations from their parent scope.

An abort signal or deadline does not prove an underlying operation stopped. Inspect
stop results and eventual completion when work cannot settle within the shutdown
budget. Do not await an operation's own parent completion or call application stop
from a callback whose completion stop is waiting for.

See [lifecycle](LIFECYCLE.md) for server shutdown and
[production](PRODUCTION.md) for deployment concerns.
