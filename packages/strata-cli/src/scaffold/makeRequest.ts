import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { toPascalCase } from './utils';

function requestScaffold(groups: string[], className: string) {
	const content = `import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, minLength, required, stringRule } from "@getstrata/core/validation/rules";

class ${className} extends FormRequest.rules({
  name: [required(), stringRule(), minLength(1), maxLength(120)],
}) {}

type ${className}Data = ReturnType<${className}["validatePayload"]>;

export default ${className};
export type { ${className}Data };
`;

	return {
		segments: ['src', 'http', 'requests', ...groups, `${className}.ts`],
		content,
		label: 'Request',
	};
}

async function makeRequestCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:request', args);

	if (!parsed) {
		return;
	}

	const [input] = parsed;

	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Request') ? name : `${name}Request`;

	if (className === 'FormRequest') {
		throw new Error('make:request requires a specific request name, such as StoreNoteRequest.');
	}

	const file = requestScaffold(parts.slice(0, -1), className);

	const path = await writeScaffoldFile(file.segments, file.content, file.label);

	console.log(`Created request: ${appRelativePath(path)}`);
	console.log(`Validate in a controller with await new ${className}().validate(request).`);
}

export { makeRequestCommand, requestScaffold };
