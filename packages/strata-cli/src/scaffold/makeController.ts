import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { toPascalCase } from './utils';

function controllerScaffold(input: string, resource: boolean) {
	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Controller') ? name : `${name}Controller`;

	const actions = ['index', 'store', 'show', 'update', 'destroy'];

	const handlers = resource
		? actions
				.map(
					(action) => `  readonly ${action}: BusinessRouteHandler = (_request, { database }) => {
    // Use this invocation's database and validate incoming data before writing.
    void database;

    throw new HttpError(501, "${className}.${action} is not implemented.");
  };`,
				)
				.join('\n\n')
		: `  readonly index: BusinessRouteHandler = () => jsonResponse({ message: "${className}" });`;

	const content = `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
${resource ? 'import { HttpError } from "@getstrata/core/errors/http";' : 'import { jsonResponse } from "@getstrata/core/http/response";'}

class ${className} {
${handlers}
}

export { ${className} };
`;

	return {
		segments: ['src', 'http', 'controllers', ...parts.slice(0, -1), `${className}.ts`],
		content,
		label: 'Controller',
	};
}

async function makeControllerCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:controller', args, ['--resource']);

	if (!parsed) {
		return;
	}

	const [input] = parsed;

	if (args.length > 2) {
		throw new Error('Specify --resource only once.');
	}

	const resource = args.includes('--resource');

	const { segments, content, label } = controllerScaffold(input, resource);

	const path = await writeScaffoldFile(segments, content, label);

	console.log(`Created controller: ${appRelativePath(path)}`);
	console.log('Register its methods in src/routes/web.ts or src/routes/api.ts.');
	console.log(
		'Construct it once in the route file with its stable services; each action receives the request and its ports.',
	);
}

export { controllerScaffold, makeControllerCommand };
