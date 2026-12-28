import type { CommandInput, StrataAppConfig } from '../types.ts';

import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile';
import { toPascalCase } from './utils';

function requestScaffold(groups: string[], className: string) {
	const content = `import { FormRequest, rule } from "@getstrata/framework/validation";

class ${className} extends FormRequest.rules({
  name: [rule.required(), rule.string(), rule.minLength(1), rule.maxLength(255)],
}) {}

export default ${className};
`;

	return {
		segments: ['src', 'http', 'requests', ...groups, `${className}.ts`],
		content,
		label: 'Request',
	};
}

async function run(_app: StrataAppConfig, { args }: CommandInput): Promise<void> {
	const parts = scaffoldNameParts(args.Name, 'make:request').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Request') ? name : `${name}Request`;

	if (className === 'FormRequest') {
		throw new Error('make:request requires a specific request name, such as StoreNoteRequest.');
	}

	const file = requestScaffold(parts.slice(0, -1), className);

	const path = await writeScaffoldFile(file.segments, file.content, file.label);

	console.log(`Created request: ${appRelativePath(path)}`);
	console.log(
		`Declare input: ${className} on the route; the handler receives the validated input.`,
	);
}

export { run };
