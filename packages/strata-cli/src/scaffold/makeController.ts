import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { scaffoldChoices, toPascalCase } from './utils';

function controllerScaffold(input: string, resource: boolean, views: boolean) {
	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Controller') ? name : `${name}Controller`;

	const actions = views
		? ['index', 'create', 'store', 'show', 'edit', 'update', 'destroy']
		: ['index', 'store', 'show', 'update', 'destroy'];

	const handlers = resource
		? actions
				.map(
					(action) => `  readonly ${action} = (): Response => {
    return jsonResponse({ message: "${className}.${action} is not implemented." }, { status: 501 });
  };`,
				)
				.join('\n\n')
		: `  readonly index = (): Response => {
    return jsonResponse({ message: "${className}" });
  };`;

	const content = `import { jsonResponse } from "@getstrata/core/http/response";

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

	const { segments, content, label } = controllerScaffold(
		input,
		resource,
		resource && (await scaffoldChoices())?.views === true,
	);

	const path = await writeScaffoldFile(segments, content, label);

	console.log(`Created controller: ${appRelativePath(path)}`);
	console.log('Register its methods in src/routes/web.ts or src/routes/api.ts.');
	console.log(
		'Construct it once in the route file with its stable services; each action receives the request and its ports.',
	);
}

export { controllerScaffold, makeControllerCommand };
