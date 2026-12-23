import { isRecord } from './sdkSchema';

interface SdkOperation {
	readonly method: string;
	readonly path: string;
	readonly operationId?: unknown;
	readonly responses?: unknown;
}

/** Where an operation lives on the client: `api.<namespace>.<name>`. */
interface SdkName {
	readonly namespace: readonly string[];
	readonly name: string;
	/** True when the path is a REST collection or member, so the resource names its types. */
	readonly resource: boolean;
}

const parameterSegment = /^\{[^{}]+\}$/;

function sdkWords(value: string): string[] {
	return value
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.split(/[^a-zA-Z0-9]+/)
		.filter(Boolean);
}

function pascalCase(value: string): string {
	return sdkWords(value)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join('');
}

function camelCase(value: string): string {
	const pascal = pascalCase(value);

	return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

/** The path segments that name an operation: without the configured prefix or a leading `api`. */
function namedSegments(path: string, prefix: string): string[] {
	const prefixed = prefix !== '/' && (path === prefix || path.startsWith(`${prefix}/`));

	const segments = (prefixed ? path.slice(prefix.length) : path).split('/').filter(Boolean);

	if (!prefixed && segments[0] === 'api') {
		segments.shift();
	}

	return segments;
}

function template(segments: readonly string[]): string {
	return segments.map((segment) => (parameterSegment.test(segment) ? '{}' : segment)).join('/');
}

function jsonSchema(response: unknown): unknown {
	const content = isRecord(response) && isRecord(response.content) ? response.content : {};

	const media = content['application/json'];

	return isRecord(media) ? media.schema : undefined;
}

type Dereference = (schema: unknown) => unknown;

function returnsList(operation: SdkOperation, dereference: Dereference): boolean {
	const schema = dereference(
		jsonSchema(isRecord(operation.responses) ? operation.responses['200'] : undefined),
	);

	if (!isRecord(schema)) {
		return false;
	}

	const data = dereference(isRecord(schema.properties) ? schema.properties.data : undefined);

	return schema.type === 'array' || (isRecord(data) && data.type === 'array');
}

function createsRecord(operation: SdkOperation, dereference: Dereference): boolean {
	const schema = dereference(
		jsonSchema(isRecord(operation.responses) ? operation.responses['201'] : undefined),
	);

	return isRecord(schema) && isRecord(schema.properties) && schema.properties.id !== undefined;
}

const verbs: Readonly<Record<string, string>> = {
	get: 'show',
	post: 'create',
	put: 'update',
	patch: 'update',
	delete: 'delete',
};

/**
 * Name every operation. REST collections and members get `list`, `create`, `show`, `update`
 * and `delete`; any other path is named by its own segments.
 */
function sdkNames<Operation extends SdkOperation>(
	operations: readonly Operation[],
	prefix: string,
	dereference: Dereference,
): Array<SdkName & { readonly operation: Operation }> {
	const entries = operations.map((operation) => {
		const segments = namedSegments(operation.path, prefix);

		return { operation, segments, key: template(segments) };
	});

	const keys = new Set(entries.map(({ key }) => key));

	const collections = new Set(
		entries
			.filter(
				({ operation }) =>
					(operation.method === 'get' && returnsList(operation, dereference)) ||
					(operation.method === 'post' && createsRecord(operation, dereference)),
			)
			.map(({ key }) => key),
	);

	for (const key of keys) {
		if (key === '{}' || key.endsWith('/{}')) {
			collections.add(key.slice(0, -3));
		}
	}

	const describe = ({ operation, segments, key }: (typeof entries)[number]): SdkName => {
		const label = `${operation.method.toUpperCase()} ${operation.path}`;

		const memberName = (text: string): string => {
			const name = camelCase(text);

			if (!name) {
				throw new Error(
					`Cannot generate TypeScript SDK for ${label}: ${JSON.stringify(text)} has no letter or digit to name a client member. Set openApi.operationId to the full name, such as "projects.show".`,
				);
			}

			return name;
		};

		const operationId = typeof operation.operationId === 'string' ? operation.operationId : '';

		const last = segments.at(-1);

		const member = last !== undefined && parameterSegment.test(last);

		const collection = !member && collections.has(key);

		const resource = member || collection;

		// A dotted operationId is the whole client path.
		if (operationId.includes('.')) {
			const parts = operationId.split('.').map(memberName);

			return { namespace: parts.slice(0, -1), name: parts.at(-1) ?? '', resource };
		}

		const namespace = segments.filter((segment) => !parameterSegment.test(segment)).map(memberName);

		if (camelCase(operationId)) {
			const name = camelCase(operationId);

			return {
				namespace: namespace.at(-1) === name ? namespace.slice(0, -1) : namespace,
				name,
				resource,
			};
		}

		const { method } = operation;

		const siblings = entries.filter((entry) => entry.key === key);

		const replaces =
			method === 'put' && siblings.some((entry) => entry.operation.method === 'patch');

		let verb = replaces ? 'replace' : (verbs[method] ?? method);

		if (collection && method === 'get') {
			verb = 'list';
		}

		const action =
			!resource &&
			last !== undefined &&
			(method === 'get' || method === 'post') &&
			siblings.length === 1 &&
			![...keys].some((other) => other.startsWith(`${key}/`));

		return action
			? { namespace: namespace.slice(0, -1), name: memberName(last), resource }
			: { namespace, name: verb, resource };
	};

	const names = entries.map((entry) => ({ operation: entry.operation, ...describe(entry) }));

	assertDistinct(names);

	return names;
}

/** `then` would make the object a thenable and `__proto__` would replace its prototype. */
const unusable = new Set(['then', '__proto__']);

function assertDistinct(names: ReadonlyArray<SdkName & { operation: SdkOperation }>): void {
	const members = new Map<string, string>();

	const namespaces = new Map<string, string>();

	const label = ({ method, path }: SdkOperation) => `${method.toUpperCase()} ${path}`;

	const fail = (operation: string, other: string, name: string): never => {
		throw new Error(
			`Cannot generate TypeScript SDK: ${operation} and ${other} are both named api.${name}. Set a distinct openApi.operationId on one of them.`,
		);
	};

	for (const { operation, namespace, name } of names) {
		const path = [...namespace, name];

		const full = path.join('.');

		if (path.some((part) => unusable.has(part)) || path[0] === 'request') {
			fail(label(operation), 'a reserved client member', full);
		}

		const taken = members.get(full) ?? namespaces.get(full);

		if (taken) {
			fail(taken, label(operation), full);
		}

		members.set(full, label(operation));

		for (let depth = 1; depth <= namespace.length; depth++) {
			const parent = namespace.slice(0, depth).join('.');

			const member = members.get(parent);

			if (member) {
				fail(member, label(operation), parent);
			}

			namespaces.set(parent, label(operation));
		}
	}
}

export type { SdkName, SdkOperation };
export { camelCase, pascalCase, sdkNames };
