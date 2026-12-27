import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { toPascalCase } from './utils';

const RESOURCE = '--resource';

/** A class for `resource(...)` whose actions are yet to be written. */
function renderResourceSkeleton(className: string) {
	const actions = ['index', 'store', 'show', 'update', 'destroy'];

	return `// Implement each action with your domain service.
export class ${className} {
${actions.map((action) => `  ${action}() {\n    return new Response(null, { status: 501 });\n  }`).join('\n\n')}
}
`;
}

async function makeControllerCommand(...args: string[]): Promise<void> {
	const resource = args.includes(RESOURCE);

	const [input] = scaffoldArguments('make:controller', args, [RESOURCE]);

	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Controller') ? name : `${name}Controller`;

	const segments = ['src', 'http', 'controllers', ...parts.slice(0, -1), `${className}.ts`];

	const content = resource ? renderResourceSkeleton(className) : `export class ${className} {}\n`;

	const path = await writeScaffoldFile(segments, content, 'Controller');

	console.log(`Created controller: ${appRelativePath(path)}`);
	console.log(
		`Write its actions and declare their routes in src/routes/web.ts or src/routes/api.ts, such as ${resource ? `resource("/...", ${className})` : `get("/...", [${className}, "action"])`}. For a whole feature use bun strata make:resource with --crud.`,
	);
}

export { makeControllerCommand };
