import { join } from 'node:path';

import { withoutComments } from '../sourceText.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';

import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile';
import { toPascalCase } from './utils';

async function run(_app: StrataAppConfig, { args }: CommandInput): Promise<void> {
	const classParts = scaffoldNameParts(args.Name, 'make:factory').map(toPascalCase);

	const leaf = classParts.at(-1) ?? '';

	classParts[classParts.length - 1] = leaf.replace(/Factory$/, '') || leaf;

	const modelName = classParts.join('');

	const filePath = join(process.cwd(), ...factorySegments(classParts));

	if (await Bun.file(filePath).exists()) {
		throw new Error(`Factory already exists: ${filePath}`);
	}

	const model = Bun.file(`${join(process.cwd(), 'src', 'models', ...classParts)}.ts`);

	if (!(await model.exists())) {
		throw new Error(
			`Model ${modelName} was not found. Create it with make:model before make:factory.`,
		);
	}

	if (/\bdefineAccountModel\(/.test(withoutComments(await model.text()))) {
		throw new Error(
			`${modelName} is the account model, which needs no factory: app.user() creates an account in a test, and accounts.create() in a seed or command.`,
		);
	}

	const { segments, content, label } = factoryScaffold(classParts);

	const path = await writeScaffoldFile(segments, content, label);

	console.log(`Created factory: ${appRelativePath(path)}`);
}

/** A parameter of a generated factory that takes a parent's key. */
interface FactoryParent {
	readonly name: string;
	readonly type: 'number' | 'string';
	readonly column: string;
	readonly model: string;
}

/** What a generated factory takes, for the generators that call it from a test. */
interface FactorySignature {
	readonly workspace: boolean;
	/** The `[column, model]` of each parent parameter, in order. */
	readonly parents: readonly (readonly [string, string])[];
}

const MARKER = '// strata:factory ';

/** The marker is a comment in the developer's file, so it may have been edited into anything. */
function markerSignature(text: string): FactorySignature | undefined {
	let value: unknown;

	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}

	return isSignature(value) ? value : undefined;
}

function isSignature(value: unknown): value is FactorySignature {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const parents: unknown = Reflect.get(value, 'parents');

	return (
		typeof Reflect.get(value, 'workspace') === 'boolean' &&
		Array.isArray(parents) &&
		parents.every(
			(pair: unknown) =>
				Array.isArray(pair) && pair.length === 2 && pair.every((item) => typeof item === 'string'),
		)
	);
}

function factoryMarker(defaults: {
	readonly workspaces: boolean;
	readonly parameters?: readonly FactoryParent[];
}): string {
	const signature: FactorySignature = {
		workspace: defaults.workspaces,
		parents: (defaults.parameters ?? []).map(({ column, model }) => [column, model]),
	};

	return `${MARKER}${JSON.stringify(signature)}`;
}

/**
 * The signature of a factory a generator wrote and nobody reshaped. A factory of any other shape
 * (the starter's user factory, a hand-written one) returns nothing and is not called, and one
 * whose marker no longer reads is `unreadable`.
 */
function factorySignature(
	source: string,
	model: string,
): FactorySignature | 'unreadable' | undefined {
	const marker = source.split('\n').find((line) => line.startsWith(MARKER));

	const parameters = new RegExp(`\\nexport function create${model}Factory\\(([^)]*)\\)`).exec(
		source,
	);

	if (!marker || !parameters) {
		return undefined;
	}

	const signature = markerSignature(marker.slice(MARKER.length));

	if (!signature) {
		return 'unreadable';
	}

	const count = (parameters[1] ?? '').split(',').filter((item) => item.trim()).length;

	return count === signature.parents.length + (signature.workspace ? 1 : 0) ? signature : undefined;
}

function factorySegments(classParts: string[]) {
	return ['src', 'db', 'factories', ...classParts.slice(0, -1), `${classParts.at(-1)}Factory.ts`];
}

function factoryScaffold(
	classParts: string[],
	defaults?: {
		readonly values: string[];
		readonly workspaces: boolean;
		/** The database assigns this key, so a definition leaves it out. */
		readonly generatedKey?: string;
		/** Columns no write of the factory names: PostgreSQL fills them. */
		readonly unwritten?: readonly string[] | undefined;
		/** Further factory parameters, after the workspace: the parents a record must reference. */
		readonly parameters?: readonly FactoryParent[];
	},
) {
	const segments = factorySegments(classParts);

	const modelName = classParts.join('');

	// From src/db/factories/<groups> to src/models/<groups>.
	const recordImport = `${'../'.repeat(classParts.length + 1)}models/${classParts.join('/')}.ts`;

	const model = ['ClassModelKey', 'Key', 'ModelAttributes'].includes(modelName)
		? 'FactoryModel'
		: modelName;

	const imported = model === modelName ? modelName : `${modelName} as ${model}`;

	const attributes = `ModelAttributes<${model}>`;

	const parameters = defaults
		? [
				...(defaults.workspaces ? ['workspaceId: number'] : []),
				...(defaults.parameters ?? []).map(({ name, type }) => `${name}: ${type}`),
			].join(', ')
		: `definition: () => ${modelName}Record`;

	// Every other column is required: one the definition misses is a type error.
	const omitted = [defaults?.generatedKey, ...(defaults?.unwritten ?? [])]
		.flatMap((column) => (column ? [JSON.stringify(column)] : []))
		.join(' | ');

	const record = defaults?.generatedKey
		? `Omit<${attributes}, ${omitted}> & { ${defaults.generatedKey}?: number }`
		: attributes;

	const declaration = defaults
		? `type ${modelName}Record = ${record};

`
		: `type ${modelName}Attributes = ${attributes};

type Key = ClassModelKey<typeof ${model}>;

type ${modelName}Record = ${modelName}Attributes[Key] extends number
  ? Omit<${modelName}Attributes, Key> & Partial<Pick<${modelName}Attributes, Key>>
  : ${modelName}Attributes;

`;

	const body = defaults
		? `  const definition = () => (${defaults.values.length ? `{ ${defaults.values.join(', ')} }` : '{}'});

`
		: '';

	const content = `import { createFactory } from "@getstrata/framework/model";
import type { ${defaults ? '' : 'ClassModelKey, '}ModelAttributes } from "@getstrata/framework/model";
import { ${imported} } from "${recordImport}";

${declaration}// Use make() for attributes in memory. Call create() for a model in the current scope.${defaults ? `\n${factoryMarker(defaults)}` : ''}
export function create${modelName}Factory(${parameters}) {
${body}  return createFactory<${modelName}Record, ${model}>({
    definition,
    persist: (values) => ${model}.create({}, values),
  });
}
`;

	return { segments, content, label: 'Factory' };
}

export { factoryScaffold, factorySignature, run };
