import { join, relative, sep } from 'node:path';

import { singularize } from '@getstrata/core/database/inflection';

import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile.ts';
import { moduleDirectory, toKebabCase, toPascalCase } from './utils.ts';

const LIFECYCLE_EVENTS = new Set(['created', 'updated', 'deleted', 'restored', 'force-deleted']);

const USAGE = 'Usage: bun strata make:listener <Name> --event <dotted.event> [--durable]';

function relativeImport(from: string, to: string): string {
	const path = relative(from, to).split(sep).join('/');

	return path.startsWith('.') ? path : `./${path}`;
}

function generatedEvent(name: string): { file: string; type: string } | undefined {
	const directory = join(process.cwd(), 'src', 'events');

	let entries: string[];

	try {
		entries = Array.from(new Bun.Glob('**/*.ts').scanSync({ cwd: directory, onlyFiles: true }));
	} catch (error) {
		if (
			error instanceof Error &&
			'code' in error &&
			error.code === 'ENOENT' &&
			'path' in error &&
			error.path === directory
		) {
			return undefined;
		}

		throw error;
	}

	const files = entries
		.filter((file) => !/\.(?:d|test|spec)\.ts$/.test(file))
		.filter(
			(file) => toKebabCase(file.slice(0, -3).split(sep).join('-')).replaceAll('-', '.') === name,
		)
		.sort();

	if (files.length > 1) {
		throw new Error(`The event "${name}" matches multiple source files: ${files.join(', ')}.`);
	}

	const [file] = files;

	if (file) {
		return { file: join(directory, file), type: file.slice(0, -3).split(sep).at(-1) ?? '' };
	}
}

function durableListener(
	name: string,
	event: string,
	linked?: { file: string; type: string },
): string {
	return `import type { DurableEvent, DurableListener, DurableListenerContext } from "@getstrata/core/events/outbox";
${
	linked
		? `import { ${linked.type}, is${linked.type}Payload, type ${linked.type}Payload } from "${linked.file}";
`
		: ''
}
export function createListener(
  handle: (payload: ${linked ? `${linked.type}Payload` : 'unknown'}, context: DurableListenerContext, event: DurableEvent) => Promise<void>,
): DurableListener {
  if (typeof handle !== "function") {
    throw new TypeError("Listener ${name} requires a handler.");
  }

  return {
    name: "${name}",
    event: ${linked?.type ?? JSON.stringify(event)},
    async handle(event, context) {
      context.signal.throwIfAborted();${
				linked
					? `

      if (!is${linked.type}Payload(event.payload)) {
        throw new Error("Invalid ${event} payload.");
      }
`
					: ''
			}

      await handle(event.payload, context, event);
    },
  };
}
`;
}

async function makeListenerCommand(...args: string[]): Promise<void> {
	if (args.includes('--help') || args.includes('-h')) {
		console.log(USAGE);

		return;
	}

	const eventFlag = args.findIndex((arg) => arg === '--event' || arg.startsWith('--event='));

	const flag = args[eventFlag];

	const separate = flag === '--event';

	const optionValue = separate ? args[eventFlag + 1] : flag?.slice('--event='.length);

	const durable = args.includes('--durable');

	const positionals = args.filter(
		(arg, index) =>
			arg !== '--durable' && index !== eventFlag && (!separate || index !== eventFlag + 1),
	);

	if (
		positionals.length !== 1 ||
		!optionValue ||
		!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(optionValue) ||
		args.filter((arg) => arg === '--durable').length > 1
	) {
		throw new Error(USAGE);
	}

	const parts = scaffoldNameParts(positionals[0], 'make:listener').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const folders = [
		'src',
		...(durable ? ['outbox', 'listeners'] : ['listeners']),
		...parts.slice(0, -1),
	];

	const directory = join(process.cwd(), ...folders);

	const generated = generatedEvent(optionValue);

	const linked = generated && {
		type: generated.type,
		file: relativeImport(directory, generated.file),
	};

	let content: string;

	const [table, action, ...extra] = optionValue.split('.');

	if (durable) {
		content = durableListener(toKebabCase(parts.join('-')), optionValue, linked);
	} else if (linked) {
		content = `import { defineEventListener } from "@getstrata/bootstrap/discoverListeners";
import { ${linked.type}, is${linked.type}Payload } from "${linked.file}";

export default defineEventListener(${linked.type}, {
  dependencies: {},
  async handle(payload, { signal }) {
    signal.throwIfAborted();
    if (!is${linked.type}Payload(payload)) {
      throw new Error("Invalid ${optionValue} payload.");
    }

    // The payload is typed after validation.
    void payload;
  },
});
`;
	} else if (table && action && extra.length === 0 && LIFECYCLE_EVENTS.has(action)) {
		const modelName = toPascalCase(singularize(table));

		const files = [
			join(process.cwd(), 'src', 'models', `${modelName}.ts`),
			join(await moduleDirectory(toKebabCase(modelName)), 'models', `${modelName}.ts`),
		];

		let modelPath: string | undefined;

		for (const file of files) {
			if (await Bun.file(file).exists()) {
				modelPath = file;
				break;
			}
		}

		if (!modelPath) {
			throw new Error(
				`Model ${modelName} was not found. Create it with make:model or make:module before make:listener.`,
			);
		}

		content = `import { defineModelListener } from "@getstrata/bootstrap/discoverListeners";
import { ${modelName} } from "${relativeImport(directory, modelPath)}";

export default defineModelListener(${modelName}, ${JSON.stringify(action)}, {
  dependencies: {},
  async handle(record, { execution }) {
    execution.signal.throwIfAborted();
    // Runs after the model change commits.
    void record;
  },
});
`;
	} else {
		content = `import { defineEventListener } from "@getstrata/bootstrap/discoverListeners";

export default defineEventListener(${JSON.stringify(optionValue)}, {
  dependencies: {},
  async handle(payload, { signal }) {
    signal.throwIfAborted();
    // Validate this event's payload before processing it.
    void payload;
  },
});
`;
	}

	const path = await writeScaffoldFile([...folders, `${name}.ts`], content, 'Listener');

	console.log(`Created listener: ${appRelativePath(path)}`);

	if (durable) {
		console.log(
			'Register the listener in src/outbox/registry.ts. Publish the event through the application outbox and run bun strata outbox:work.',
		);
	} else {
		console.log(
			`Application startup discovers this listener for "${optionValue}" from src/listeners.`,
		);
	}
}

export { makeListenerCommand };
