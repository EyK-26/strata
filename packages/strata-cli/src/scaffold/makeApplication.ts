import type { ApplicationCommandMap, StrataCommandLoader } from '../types';

import {
	appRelativePath,
	scaffoldArguments,
	scaffoldNameParts,
	writeScaffoldFile,
} from './scaffoldFile';
import { scaffoldChoices, toKebabCase, toPascalCase } from './utils';

function template(
	label: string,
	directory: string,
	render: (name: string, key: string, depth: number, unit: boolean, rls: boolean) => string,
	suffix = label,
) {
	return (input: string, unit = false, rls = false) => {
		const parts = scaffoldNameParts(input, `make:${label.toLowerCase()}`).map(toPascalCase);

		const leaf = parts.pop() ?? '';

		const name = leaf.endsWith(suffix) ? leaf : leaf + suffix;

		const filename = label === 'Test' ? `${name}.test.ts` : `${name}.ts`;

		const folder = unit ? 'tests/unit' : directory;

		const key = toKebabCase([...parts, leaf].join('-'));

		return {
			key,
			label,
			segments: [...folder.split('/'), ...parts, filename],
			content: render(name, key, parts.length, unit, rls),
		};
	};
}

const seederScaffold = template(
	'Seeder',
	'src/db/seeders',
	(name) =>
		`import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";

export async function ${name}(_selected: DatabaseSession | TransactionSession): Promise<void> {
  // Add repeatable writes. Use the model selected by this session, or DB.run for class queries.
}
`,
);

const templates = {
	'make:seeder': seederScaffold,
	'make:middleware': template(
		'Middleware',
		'src/http/middleware',
		(name) =>
			`import type { Middleware as MiddlewareHandler } from "@getstrata/core/http/middleware";

export const ${name}: MiddlewareHandler = (_request, next) => {
  return next();
};
`,
	),
	'make:event': template(
		'Event',
		'src/events',
		(name, key) =>
			`import type { TransactionSession } from "@getstrata/core/database/session";
import type { EventDispatcher } from "@getstrata/core/events";
import type { SqlOutbox } from "@getstrata/core/events/outbox";

export const ${name} = "${key.replaceAll('-', '.')}" as const;

export interface ${name}Payload {
  readonly id: number;
}

export function is${name}Payload(payload: unknown): payload is ${name}Payload {
  return typeof payload === "object" && payload !== null &&
    "id" in payload && typeof payload.id === "number" && Number.isSafeInteger(payload.id);
}

export function dispatch${name}(bus: EventDispatcher, payload: ${name}Payload): Promise<void> {
  return bus.dispatch(${name}, payload);
}

export function publish${name}(outbox: Pick<SqlOutbox, "publish">, transaction: TransactionSession, payload: ${name}Payload) {
  return outbox.publish(transaction, ${name}, payload);
}
`,
		'',
	),
	'make:notification': template(
		'Notification',
		'src/notifications',
		(name) =>
			`import { Notification as NotificationBase } from "@getstrata/core/notifications";

export class ${name} extends NotificationBase {
  constructor(readonly subject: string, readonly body: string) {
    super();
  }

  override via() {
    return ["mail"];
  }

  override toMail() {
    return { subject: this.subject, body: this.body };
  }
}
`,
	),
	'make:mail': template(
		'Mail',
		'src/mail',
		(name) =>
			`import { buildMarkdownMailMessage } from "@getstrata/core/mail/markdownMailable";

export function ${name}(to: string, appName: string) {
  return buildMarkdownMailMessage({
    to,
    subject: "A message from " + appName,
    markdown: "Thank you for using our application.",
    layout: { footer: "Sent by " + appName },
  });
}
`,
	),
	'make:provider': template(
		'Provider',
		'src/providers',
		(name, key) =>
			`import { service } from "@getstrata/core/contracts/services";
import { createServiceToken } from "@getstrata/core/contracts/token";

export const ${name}Token = createServiceToken<Readonly<{ name: string }>>("${key}");

export const ${name} = service(${name}Token, {
  // Tokens listed in dependencies are passed to create.
  create: () => ({ name: "${key}" }),
});
`,
	),
	'make:command': template(
		'Command',
		'src/cli/commands',
		(_name, key, _depth, _unit, rls) =>
			`import type { ApplicationCommand } from "@getstrata/cli";

export default {
  name: "${key}",
  description: "Run the ${key.replaceAll('-', ' ')} application task",
  ${rls ? 'arguments: [{ name: "workspace-id", description: "Workspace for this command" }],\n  ' : ''}options: { quiet: { type: "boolean", description: "Omit the success message" } },
  examples: ["bun strata ${key}${rls ? ' 1' : ''} --quiet"],
  async run({ ${rls ? 'withWorkspace, args' : 'withDatabase'}, options }) {
    await ${rls ? 'withWorkspace(args["workspace-id"], ' : 'withDatabase('}async (database) => {
      // Replace this query with the application's command logic.
      await database.execute({ text: "SELECT 1", params: [] });
    });

    if (!options.quiet) {
      console.log("${key} completed.");
    }
  },
} satisfies ApplicationCommand & { name: string };
`,
	),
	'make:resource': template(
		'Resource',
		'src/http/resources',
		(name) =>
			`import { JsonResource as ResourceBase } from "@getstrata/core/http/resources";

export function ${name}(record: { id: number | string }) {
  return ResourceBase.make({ id: record.id });
}
`,
	),
	'make:test': template(
		'Test',
		'tests/feature',
		(name, _key, depth, unit, rls) =>
			unit
				? `import { expect, test } from "bun:test";

test("${name}", () => {
  // Replace this example with an assertion against your application logic.
  expect("example".toUpperCase()).toBe("EXAMPLE");
});
`
				: `import { expect, test } from "bun:test";
import { createTestApp, testEnvironment } from "@getstrata/bootstrap/testing";
import { createApp } from "${'../'.repeat(depth + 2)}src/bootstrap/createApp.ts";

const environment = testEnvironment(process.env, { rls: ${rls} });

test.skipIf(!environment)("${name}", async () => {
  if (!environment) {
    return;
  }

  const app = await createTestApp({
    environment,
    start: environment => createApp({ environment, migrate: false }),
  });

  try {
    expect((await app.get("/ready")).status).toBe(200);
  } finally {
    await app.stop();
  }
});
`,
		'',
	),
	'make:rule': template(
		'Rule',
		'src/rules',
		(name) =>
			`import type { ValidationRule as RuleHandler } from "@getstrata/core/validation/rules";

export const ${name}: RuleHandler = (field, value) => {
  return typeof value === "string" && value.trim() !== "" ? undefined : field + " must contain text.";
};
`,
	),
	'make:exception': template(
		'Exception',
		'src/exceptions',
		(name) =>
			`import { HttpError } from "@getstrata/core/errors/http";

export class ${name} extends HttpError {
  constructor() {
    super(400, "Invalid request.");
  }
}
`,
	),
	'make:observer': template(
		'Observer',
		'src/observers',
		(name, key) =>
			`import { valueService } from "@getstrata/core/contracts/services";
import { createServiceToken } from "@getstrata/core/contracts/token";
import type { ModelObserver as LifecycleHooks } from "@getstrata/core/database/definitions";

export const ${name} = createServiceToken<LifecycleHooks<unknown>>("${key}");

export const ${name}Service = valueService(${name}, {
  created(_model) {
    // Handle a newly created record.
  },
});
`,
	),
};

function loader(
	command: string,
	scaffold: typeof seederScaffold,
	registered: ApplicationCommandMap,
): StrataCommandLoader {
	return async () =>
		async (...args) => {
			const parsed = scaffoldArguments(command, args, command === 'make:test' ? ['--unit'] : []);

			if (args.length > 2) {
				throw new Error('Specify --unit only once.');
			}

			const hasTenantScope =
				command === 'make:command' || (command === 'make:test' && !args.includes('--unit'));

			const rls = hasTenantScope && (await scaffoldChoices())?.tenancy === 'rls';

			const { segments, content, label, key } = scaffold(parsed[0], args.includes('--unit'), rls);

			if (command === 'make:command') {
				// The command registry itself loads the scaffold definitions.
				const { commandDefinition } = await import('../commandDefinitions.ts');

				if (Object.hasOwn(registered, key)) {
					throw new Error(
						`Application command "${key}" already exists. Choose a unique command name.`,
					);
				}

				if (commandDefinition(key)) {
					throw new Error(
						`"${key}" conflicts with a built-in Strata command. Choose a different command name.`,
					);
				}
			}

			const target = await writeScaffoldFile(segments, content, label);

			console.log(`Created ${label} in: ${appRelativePath(target)}`);

			if (command === 'make:command') {
				console.log(
					`The starter discovers commands in src/cli/commands. See bun strata help ${key}.`,
				);
			} else if (command === 'make:seeder') {
				console.log(
					'Import the seeder and call it with the selected database session in src/db/seed.ts.',
				);
			}
		};
}

type TemplateCommand = keyof typeof templates;

/** The command that writes one file from the template registered under `command`. */
function templateMaker(
	command: TemplateCommand,
	registered: ApplicationCommandMap = {},
): StrataCommandLoader {
	return loader(command, templates[command], registered);
}

export type { TemplateCommand };
export { seederScaffold, templateMaker };
