# Application discovery

An application declares most things by putting a file in a conventional directory under its
root. Every boot imports them, so keep import-time business effects out of these files.

| Place                        | Export                                                                           | Named by                                       |
| ---------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------- |
| `src/models`                 | model classes; other exports are ignored                                         | the class                                      |
| `src/policies`               | default: a class that extends `Policy` and takes no constructor arguments        | `static resource`, else the plural of the name |
| `src/jobs`                   | job classes with a static `jobName` and `handle`                                 | `jobName`                                      |
| `src/listeners`              | default: `defineModelListener`, `defineEventListener` or `defineDurableListener` | the durable listener's `name`                  |
| `src/commands`               | default: `{ name, description, run }`                                            | `name`                                         |
| `src/modules/<dir>/index.ts` | default: an `AppModule`                                                          | `name`                                         |
| `src/providers`              | default: a `service` or `resourceService` declaration, or an array               | the token                                      |
| `src/schedule.ts`            | default: a function that takes the schedule and the services                     | the task names                                 |
| `src/db/seed.ts`             | default: a function that takes the seed context (`strata db:seed`)               |                                                |
| `resources/js/render.tsx`    | `renderPage`, in a `frontend: 'react'` application                               |                                                |

A missing directory is empty. Scanning is recursive (a module directory is not), imports run
in parallel and register in lexical order, and an export reached twice (through an `index.ts`,
say) is registered once. Test, spec and declaration files are skipped. A symbolic link, a
module directory without `index.ts`, a file that exports nothing its directory expects and
two declarations under one name each fail the boot with the file's path.

A policy class without a `Policy` suffix or `static resource`, and one with constructor
arguments, is refused. Only the default export of a file in `src/policies` is registered.

A file that cannot be loaded is refused at boot, by commands and by `strata dev` with its path,
the line where Bun reports one, and the reason:
`Cannot load src/policies/TicketPolicy.ts:3:7: Unexpected =`. Passwords in URLs and the values of
secret settings are cut from the message; `--verbose` prints the underlying error unchanged.

## Listing declarations instead

`register` gives a list in place of discovery, for bundled applications and tests. A listed
kind is not discovered, even when the list is empty.

```ts
export default defineApplication({
	name: 'shop',
	auth,
	register: {
		models: [User],
		policies: [ProductPolicy],
		jobs: [NotificationJob],
		listeners: [notificationListener],
		modules: [commerceModule],
		providers: [clockProvider],
	},
});
```

The kinds are `models`, `policies`, `jobs`, `listeners`, `commands`, `modules`, `providers`,
`schedule` and `renderPage`. Statically import the entries so that a bundler includes them.
Framework default jobs are always registered. The arrays are copied when the application is
built.

## Jobs, listeners and modules

A job class may implement `handle` as a method or an instance arrow field. Each attempt
constructs it with the application's read-only services as its only constructor argument
(see [application services in jobs](QUEUES.md#application-services-in-jobs)). Two different
classes with one `jobName` fail before any of them is registered.

For in-process listeners use `defineModelListener` or `defineEventListener` from
`@getstrata/bootstrap/listeners`, with
[named service dependencies](application-providers.md#injecting-services-into-handlers);
for durable ones `defineDurableListener` from `@getstrata/core/events/outbox`. On each model,
repeated registrations of the same observer token run once.

`defineEventListener(event, (payload, signal) => ...)` supplies an abort signal as the second
argument; the declaration with named dependencies receives it in `context.signal`. It follows
application shutdown and any signal passed to `dispatch(event, payload, signal)`. Shutdown
unsubscribes and waits for admitted deliveries within the shutdown budget. Dispatch reports
listener failures to its caller in an `AggregateError`.

A module's `abilities` lists individual names under `admin` and `member`, and under
`workspace.admin` and `workspace.owner` for workspace roles. An application with workspace
grants refuses module `admin` grants at boot. Module `order` sorts ascending with default 100;
folder order breaks ties.
