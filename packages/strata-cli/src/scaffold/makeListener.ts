import { access } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { singularize } from '@getstrata/core/database/inflection';

import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { moduleDirectory, toKebabCase, toPascalCase } from './utils';

async function makeListenerCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:listener', args);

	if (!parsed) {
		return;
	}

	const [name, resolvedEventName] = parsed;

	if (!resolvedEventName?.trim()) {
		throw new Error('make:listener requires an event, such as products.created or order-placed.');
	}

	const listenerSlug = toKebabCase(name);

	const directory = join(process.cwd(), 'src', 'listeners');

	const listenerPath = join(directory, `${listenerSlug}.ts`);

	try {
		await access(listenerPath);
		throw new Error(`Listener already exists: ${listenerPath}`);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith('Listener already exists:')) {
			throw error;
		}
	}

	const [table, action, ...extra] = resolvedEventName.split('.');

	const modelEvent =
		extra.length === 0 &&
		['created', 'updated', 'deleted', 'restored', 'force-deleted'].includes(action ?? '');

	const modelName = toPascalCase(singularize(table ?? name));

	let modelImport = `../models/${modelName}.ts`;

	if (modelEvent) {
		const candidates = [
			join(process.cwd(), 'src', 'models', `${modelName}.ts`),
			join(await moduleDirectory(toKebabCase(modelName)), 'models', `${modelName}.ts`),
		];

		let modelPath: string | undefined;

		for (const candidate of candidates) {
			if (await Bun.file(candidate).exists()) {
				modelPath = candidate;
				break;
			}
		}

		if (!modelPath) {
			throw new Error(
				`Model ${modelName} was not found. Create it with make:model or make:module before make:listener.`,
			);
		}

		modelImport = relative(directory, modelPath).split(sep).join('/');

		if (!modelImport.startsWith('.')) {
			modelImport = `./${modelImport}`;
		}
	}

	const content = modelEvent
		? `import { defineModelListener } from "@getstrata/bootstrap/discoverListeners";
import { ${modelName} } from "${modelImport}";

export default defineModelListener(${modelName}, ${JSON.stringify(action)}, async row => {
  void row;
});
`
		: `import { defineEventListener } from "@getstrata/bootstrap/discoverListeners";

export default defineEventListener(${JSON.stringify(resolvedEventName)}, async payload => {
  void payload;
});
`;

	await writeScaffoldFile(relative(process.cwd(), listenerPath).split(sep), content, 'Listener');

	console.log(`Created listener in: ${appRelativePath(listenerPath)}`);
	console.log(`Listening for event: ${resolvedEventName}`);
	console.log('It will be auto-discovered from src/listeners/ on the next app boot.');
}

export { makeListenerCommand };
