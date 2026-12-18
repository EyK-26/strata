import type { StrataCommandLoader } from '../types';

import {
	appRelativePath,
	scaffoldArguments,
	scaffoldNameParts,
	writeScaffoldFile,
} from './scaffoldFile';
import { toKebabCase, toPascalCase } from './utils';

function template(
	label: string,
	directory: string,
	render: (name: string, key: string) => string,
	suffix = label,
) {
	return (input: string, unit = false) => {
		const parts = scaffoldNameParts(input, `make:${label.toLowerCase()}`).map(toPascalCase);

		const leaf = parts.pop() ?? '';

		const name = leaf.endsWith(suffix) ? leaf : leaf + suffix;

		const filename = label === 'Test' ? `${name}.test.ts` : `${name}.ts`;

		const folder = unit ? 'tests/unit' : directory;

		return {
			label,
			segments: [...folder.split('/'), ...parts, filename],
			content: render(name, toKebabCase([...parts, leaf].join('-'))),
		};
	};
}

const seederScaffold = template(
	'Seeder',
	'src/db/seeders',
	(name) =>
		`import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";

export async function ${name}(_selected: DatabaseSession | TransactionSession): Promise<void> {
  // Insert repeatable fixtures using the seed command's selected session.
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
			`import type * as events from "@getstrata/core/events";

export class ${name} {
  static readonly eventName = "${key}";

  constructor(readonly id: string | number) {}

  dispatch(bus: events.EventDispatcher) {
    return bus.dispatch(${name}.eventName, { id: this.id });
  }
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

export function ${name}(to: string, subject: string, markdown: string) {
  return buildMarkdownMailMessage({ to, subject, markdown });
}
`,
	),
	'make:provider': template(
		'Provider',
		'src/providers',
		(name, key) =>
			`import type { ProviderDefinition } from "@getstrata/core/contracts/application";

export const ${name}: ProviderDefinition = {
  name: "${key}",
  services: [],
  setup(_scope) {
    // Configure startup work here. Declare service bindings in services above.
  },
};
`,
	),
	'make:command': template(
		'Command',
		'src/cli/commands',
		(name, key) =>
			`import type { StrataCommand as CommandHandler } from "@getstrata/cli";

export const ${name}: CommandHandler = (..._args) => {
  console.log("Running ${key}");
};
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
		(name) =>
			`import { test } from "bun:test";

test.todo("${name} describes the expected behavior");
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

function loader(command: string, scaffold: typeof seederScaffold): StrataCommandLoader {
	return async () =>
		async (...args) => {
			const parsed = scaffoldArguments(command, args, command === 'make:test' ? ['--unit'] : []);

			if (!parsed) {
				return;
			}

			if (args.length > 2) {
				throw new Error('Specify --unit only once.');
			}

			const { segments, content, label } = scaffold(parsed[0], args.includes('--unit'));

			const target = await writeScaffoldFile(segments, content, label);

			console.log(`Created ${label} in: ${appRelativePath(target)}`);
		};
}

type TemplateCommand = keyof typeof templates;

/** The command that writes one file from the template registered under `command`. */
function templateMaker(command: TemplateCommand): StrataCommandLoader {
	return loader(command, templates[command]);
}

export type { TemplateCommand };
export { seederScaffold, templateMaker };
