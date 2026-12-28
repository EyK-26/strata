import type { CommandInput, RunCommand, StrataAppConfig } from '../types.ts';

import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile';
import { scaffoldChoices, toKebabCase, toPascalCase } from './utils';

function template(
	label: string,
	directory: string,
	render: (name: string, key: string, unit: boolean, workspaces: boolean) => string,
	suffix = label,
) {
	return (input: string, unit = false, workspaces = false) => {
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
			content: render(name, key, unit, workspaces),
		};
	};
}

const seederScaffold = template(
	'Seeder',
	'src/db/seeders',
	(name) =>
		`import type { SeedContext } from "@getstrata/framework/application";

/** Development data: one transaction, with models ready and accounts to create. */
export default async function ${name}(_context: SeedContext): Promise<void> {
  // Add repeatable writes.
}
`,
);

const templates = {
	'make:seeder': seederScaffold,
	'make:middleware': template(
		'Middleware',
		'src/http/middleware',
		(name) =>
			`import type {
  Middleware as MiddlewareHandler,
} from "@getstrata/framework/http";

export const ${name}: MiddlewareHandler = (_request, next) => {
  return next();
};
`,
	),
	'make:event': template(
		'Event',
		'src/events',
		(name, key) =>
			`import type { ModuleServices } from "@getstrata/framework/application";
import type { TransactionSession } from "@getstrata/framework/database";

export const ${name} = "${key.replaceAll('-', '.')}" as const;

export interface ${name}Payload {
  readonly id: number;
}

export function is${name}Payload(payload: unknown): payload is ${name}Payload {
  return typeof payload === "object" && payload !== null &&
    "id" in payload && typeof payload.id === "number" && Number.isSafeInteger(payload.id);
}

export function dispatch${name}(bus: ModuleServices["events"], payload: ${name}Payload): Promise<void> {
  return bus.dispatch(${name}, payload);
}

export function publish${name}(outbox: ModuleServices["outbox"], transaction: TransactionSession, payload: ${name}Payload) {
  return outbox.publish(transaction, ${name}, payload);
}
`,
		'',
	),
	'make:notification': template(
		'Notification',
		'src/notifications',
		(name) =>
			`import { Notification as NotificationBase } from "@getstrata/framework/mail";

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
			`import { buildMarkdownMailMessage } from "@getstrata/framework/mail";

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
			`import { createServiceToken, service } from "@getstrata/framework/services";

export const ${name}Token = createServiceToken<Readonly<{ name: string }>>("${key}");

export default service(${name}Token, {
  // Tokens listed in dependencies are passed to create.
  create: () => ({ name: "${key}" }),
});
`,
	),
	'make:command': template(
		'Command',
		'src/commands',
		(_name, key, _unit, workspaces) =>
			`import type { NamedCommand } from "@getstrata/framework/application";

export default {
  name: "${key}",
  description: "Run the ${key.replaceAll('-', ' ')} application task",
  ${workspaces ? 'arguments: [{ name: "workspace-id", description: "Workspace for this command" }],\n  ' : ''}options: { quiet: { type: "boolean", description: "Omit the success message" } },
  examples: ["bun strata ${key}${workspaces ? ' 1' : ''} --quiet"],
  async run({ ${workspaces ? 'withWorkspace, args' : 'withDatabase'}, options }) {
    await ${workspaces ? 'withWorkspace(args["workspace-id"], ' : 'withDatabase('}async (database) => {
      // Replace this query with the application's command logic.
      await database.execute({ text: "SELECT 1", params: [] });
    });

    if (!options.quiet) {
      console.log("${key} completed.");
    }
  },
} satisfies NamedCommand;
`,
	),
	'make:resource': template(
		'Resource',
		'src/http/resources',
		(name) =>
			`import { defineJsonResource } from "@getstrata/framework/http";

export const ${name} = defineJsonResource<{ id: number }>()({
  id: { schema: { type: "integer", minimum: 1 }, read: (record) => record.id },
});
`,
	),
	'make:test': template(
		'Test',
		'tests/feature',
		(name, _key, unit) =>
			unit
				? `import { expect, test } from "bun:test";

test("${name}", () => {
  // Replace this example with an assertion against your application logic.
  expect("example".toUpperCase()).toBe("EXAMPLE");
});
`
				: `import { test } from "bun:test";
import { useApplication } from "@getstrata/framework/testing";

const app = useApplication();

test("${name}", async () => {
  // Sign in with app.actingAs(await app.user()) for a route that needs a user.
  (await app.get("/ready")).assertOk();
});
`,
		'',
	),
	'make:rule': template(
		'Rule',
		'src/rules',
		(name) =>
			`import type {
  ValidationRule as RuleHandler,
} from "@getstrata/framework/validation";

export const ${name}: RuleHandler = (value, field) => {
  return typeof value === "string" && value.trim() !== "" ? undefined : field + " must contain text.";
};
`,
	),
	'make:exception': template(
		'Exception',
		'src/exceptions',
		(name) =>
			`import { HttpError } from "@getstrata/framework/errors";

export class ${name} extends HttpError {
  constructor() {
    super(400, "Invalid request.");
  }
}
`,
	),
};

/** Refuses a command name the application or the CLI has already. */
async function assertUnusedCommandName(app: StrataAppConfig, key: string): Promise<void> {
	// The command registry itself loads the scaffold definitions.
	const { commandDefinition } = await import('../commandDefinitions.ts');

	const { loadAppCommands } = await import('../resolveApp.ts');

	const declared = await loadAppCommands(app, (name) => commandDefinition(name) !== undefined);

	if (Object.hasOwn(declared, key)) {
		throw new Error(`Application command "${key}" already exists. Choose a unique command name.`);
	}

	if (commandDefinition(key)) {
		throw new Error(
			`"${key}" conflicts with a built-in Strata command. Choose a different command name.`,
		);
	}
}

type TemplateCommand = keyof typeof templates;

/** The command that writes one file from the template registered under `command`. */
function templateCommand(command: TemplateCommand): RunCommand {
	return async (app, { args, options }: CommandInput) => {
		const workspaces = command === 'make:command' && (await scaffoldChoices())?.workspaces === true;

		const { segments, content, label, key } = templates[command](
			args.Name ?? '',
			options.unit === true,
			workspaces,
		);

		if (command === 'make:command') {
			await assertUnusedCommandName(app, key);
		}

		const target = await writeScaffoldFile(segments, content, label);

		console.log(`Created ${label} in: ${appRelativePath(target)}`);

		if (command === 'make:command') {
			console.log(`Strata runs the commands of src/commands. See bun strata help ${key}.`);
		} else if (command === 'make:seeder') {
			console.log(
				'Run it with bun strata db:seed <name>, or call it from src/db/seed.ts with the same context.',
			);
		}
	};
}

export type { TemplateCommand };
export { seederScaffold, templateCommand };
