import { CSRF_HEADER, CSRF_MISMATCH_CODE } from '../http/csrfToken';
import { apiPrefix } from '../runtime/appKeyPrefix';

import type { OpenApiSpec } from './generator';
import type {
	OpenApiMediaType,
	OpenApiOperation,
	OpenApiParameter,
	OpenApiResponse,
} from './registeredRoute';
import { camelCase, pascalCase, type SdkName, sdkNames } from './sdkNames';
import { sdkQuerySerialization } from './sdkQuery';
import { sdkClientOptions, sdkResultTypes, sdkRuntime } from './sdkRuntime';
import {
	dereferenceSchema,
	isLocalSchemaReference,
	isRecord,
	resolveLocalSchemaReference,
	sdkFormShape,
	sdkProperty,
	sdkSchemaType,
	type SdkTypeNames,
} from './sdkSchema';

const methods = new Set(['get', 'head', 'post', 'put', 'delete', 'patch', 'options', 'trace']);

/**
 * Spec operations are typed `unknown` because callers may pass any OpenAPI document; SDK
 * generation reads them as OpenAPI operation objects (no validation here).
 */
function operationMetadata(operation: unknown): OpenApiOperation {
	return operation as OpenApiOperation;
}

/** Follow `$ref`s of parameters, request bodies and responses into the document's components. */
function dereference<Target>(
	value: unknown,
	spec: OpenApiSpec,
	kind: string,
	label: string,
	guard: (target: unknown) => target is Target,
): Target {
	const components: Readonly<Record<string, unknown>> = spec.components;

	const section = components[kind];

	const prefix = `#/components/${kind}/`;

	const seen = new Set<unknown>();

	let current = value;

	while (isRecord(current) && current.$ref !== undefined) {
		const reference = String(current.$ref);

		const key = reference.slice(prefix.length).replace(/~1/g, '/').replace(/~0/g, '~');

		if (
			seen.has(current) ||
			!reference.startsWith(prefix) ||
			!isRecord(section) ||
			!Object.hasOwn(section, key)
		) {
			throw new Error(
				`Cannot generate TypeScript SDK for ${label}: cannot resolve $ref ${JSON.stringify(reference)} in components.${kind}.`,
			);
		}

		seen.add(current);
		current = section[key];
	}

	if (!guard(current)) {
		throw new Error(
			`Cannot generate TypeScript SDK for ${label}: ${JSON.stringify(current)} is not one of the ${kind}.`,
		);
	}

	return current;
}

function isParameter(value: unknown): value is OpenApiParameter {
	return isRecord(value) && typeof value.name === 'string' && typeof value.in === 'string';
}

function isResponse(value: unknown): value is OpenApiResponse {
	return isRecord(value);
}

function isRequestBody(value: unknown): value is OpenApiOperation['requestBody'] {
	return value === undefined || (isRecord(value) && isRecord(value.content));
}

/** `default` and ranges describe no status the client can type, so they may not carry a body. */
function resolveResponses(
	responses: Readonly<Record<string, OpenApiResponse>>,
	spec: OpenApiSpec,
	label: string,
): Record<string, OpenApiResponse> {
	return Object.fromEntries(
		Object.entries(responses).map(([status, value]) => {
			const response = dereference(value, spec, 'responses', label, isResponse);

			if (/^(default|[1-5]XX)$/i.test(status) && Object.keys(response.content ?? {}).length) {
				throw new Error(
					`Cannot generate TypeScript SDK for ${label}: a ${JSON.stringify(status)} response with a body is not supported. Document each status code.`,
				);
			}

			return [status, response];
		}),
	);
}

function resolveParameters(values: unknown, spec: OpenApiSpec, label: string) {
	return (Array.isArray(values) ? values : []).map((value) =>
		dereference(value, spec, 'parameters', label, isParameter),
	);
}

function sdkOperations(spec: OpenApiSpec) {
	return Object.entries(spec.paths).flatMap(([path, item]) => {
		if ('$ref' in item) {
			throw new Error(
				`Cannot generate TypeScript SDK for ${path}: path item $ref is not supported.`,
			);
		}

		return Object.entries(item)
			.filter(([method]) => methods.has(method))
			.map(([method, value]) => {
				const operation = operationMetadata(value);

				const label = `${method.toUpperCase()} ${path}`;

				const own = resolveParameters(operation.parameters, spec, label);

				const shared = resolveParameters(
					'parameters' in item ? item.parameters : undefined,
					spec,
					label,
				).filter((parameter) =>
					own.every((other) => other.name !== parameter.name || other.in !== parameter.in),
				);

				return {
					...operation,
					parameters: [...shared, ...own],
					requestBody: dereference(
						operation.requestBody,
						spec,
						'requestBodies',
						label,
						isRequestBody,
					),
					responses: resolveResponses(operation.responses ?? {}, spec, label),
					path,
					method,
					label,
				};
			});
	});
}

type SdkOperation = ReturnType<typeof sdkOperations>[number];

type NamedOperation = SdkName & { readonly operation: SdkOperation };

function mediaType(type: string): string {
	return type.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function isJson(type: string): boolean {
	return mediaType(type) === 'application/json' || mediaType(type).endsWith('+json');
}

function jsonContent(content: Record<string, OpenApiMediaType> | undefined) {
	return Object.entries(content ?? {}).find(([type]) => isJson(type))?.[1];
}

/** Names a type alias may not take: the client's exports and the global types in the file. */
const reservedTypes = new Set(
	'Array Awaited Blob BodyInit Boolean CallOptions Client ClientOptions CommonClientOptions CookieClientOptions TokenClientOptions Date Error ErrorStatus Exclude Extract Failure FieldErrors File FormData Function Headers Map NonNullable Number Object Omit OtherFailure Parameters Partial Pick Promise Readonly ReadonlyArray ReadableStream Record Request RequestInit Required Response ReturnType Set String Success SuccessStatus Uint8Array UnexpectedResponseError ValidationFailure'.split(
		' ',
	),
);

/** A declarable form of a derived type name. */
function typeName(base: string): string {
	const name = /^[A-Za-z]/.test(base) ? base : `Type${base}`;

	return reservedTypes.has(name) ? `${name}Type` : name;
}

interface Declaration {
	readonly name: string;
	readonly schema: unknown;
	readonly type?: string;
}

/** Name the operation or type an unsupported construct was found in. */
function inContext<Result>(context: string, render: () => Result): Result {
	try {
		return render();
	} catch (error) {
		if (!(error instanceof Error) || error.message.startsWith('Cannot generate')) {
			throw error;
		}

		throw new Error(`Cannot generate TypeScript SDK for ${context}: ${error.message}`);
	}
}

/** An alias that reaches itself without an object or array in between does not compile. */
function assertFinite(key: string, components: Readonly<Record<string, unknown>>): void {
	const visit = (schema: unknown, seen: ReadonlySet<unknown>): void => {
		if (!isRecord(schema)) {
			return;
		}

		if (seen.has(schema)) {
			throw new Error(
				`Cannot generate TypeScript SDK: components.schemas.${key} refers to itself without an object or array in between.`,
			);
		}

		const next = new Set(seen).add(schema);

		if (isLocalSchemaReference(schema.$ref)) {
			visit(resolveLocalSchemaReference(schema.$ref, components), next);
		}

		for (const branch of [schema.allOf, schema.anyOf, schema.oneOf].filter(Array.isArray).flat()) {
			visit(branch, next);
		}
	};

	visit(components[key], new Set());
}

/**
 * Exported aliases for component schemas, resources and request bodies. A schema identical to a
 * declared one is written as its alias wherever it appears.
 */
function createTypeRegistry(components: Readonly<Record<string, unknown>>) {
	const declarations: Declaration[] = [];

	const taken = new Map<string, string>();

	const bySchema = new Map<string, string>();

	const references = new Map<string, string>();

	const names: SdkTypeNames = {
		reference: (reference) => references.get(reference),
		schema: (schema) => bySchema.get(JSON.stringify(schema)),
	};

	const render = (schema: unknown) => sdkSchemaType(schema, components, names);

	for (const [key, schema] of Object.entries(components)) {
		const base = pascalCase(key).replace(/^(?=\d|$)/, 'Schema');

		let name = base;

		for (let suffix = 2; reservedTypes.has(name) || taken.has(name); suffix++) {
			name = `${base}${suffix}`;
		}

		taken.set(name, JSON.stringify(schema));
		references.set(`#/components/schemas/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, name);
		declarations.push({ name, schema });
	}

	return {
		render,
		isDeclared: (schema: unknown) => names.schema(schema) !== undefined,
		/**
		 * Declare the first free candidate name; keep the type inline when all are in use. A
		 * schema declared as not `shared` is named only where the caller uses the name.
		 */
		declare(candidates: readonly string[], schema: unknown, shared = true): string | undefined {
			const identity = JSON.stringify(schema);

			const reference = isRecord(schema) && isLocalSchemaReference(schema.$ref);

			const object =
				isRecord(schema) && (schema.properties ?? schema.allOf ?? schema.oneOf ?? schema.anyOf);

			if (reference || !object) {
				return undefined;
			}

			const name = candidates
				.map(typeName)
				.find((candidate) => !taken.has(candidate) || taken.get(candidate) === identity);

			if (!name || taken.has(name)) {
				return name;
			}

			const existing = bySchema.get(identity);

			taken.set(name, identity);

			if (shared) {
				bySchema.set(identity, existing ?? name);
			}

			declarations.push({ name, schema, ...(existing ? { type: existing } : {}) });

			return name;
		},
		/** Rendered last, so each alias can refer to the others. */
		aliases: () => {
			for (const key of Object.keys(components)) {
				assertFinite(key, components);
			}

			return declarations.map(({ name, schema, type }) => {
				const own = JSON.stringify(schema);

				const others: SdkTypeNames = {
					reference: names.reference,
					schema: (value) => (JSON.stringify(value) === own ? undefined : names.schema(value)),
				};

				const text = inContext(
					`components.schemas (type ${name})`,
					() => type ?? sdkSchemaType(schema, components, others),
				);

				return `export type ${name} = ${text};\n`;
			});
		},
	};
}

type TypeRegistry = ReturnType<typeof createTypeRegistry>;

function singular(word: string): string {
	if (/ies$/i.test(word)) {
		return `${word.slice(0, -3)}y`;
	}

	if (/(ss|us|x|ch|sh)es$/i.test(word)) {
		return word.slice(0, -2);
	}

	return /[^s]s$/i.test(word) ? word.slice(0, -1) : word;
}

function resourceTypeNames(namespace: readonly string[]): string[] {
	const words = namespace.map((part) => pascalCase(singular(part)));

	return words.map((_, index) => words.slice(words.length - 1 - index).join(''));
}

type Dereference = (schema: unknown) => unknown;

/** The `data` and `meta` schemas of a `{ data: [...], meta: {...} }` response. */
function pageSchema(schema: unknown, resolve: Dereference) {
	const target = resolve(schema);

	const properties = isRecord(target) && isRecord(target.properties) ? target.properties : {};

	const { data, meta } = properties;

	const list = resolve(data);

	return Object.keys(properties).length === 2 &&
		isRecord(list) &&
		list.type === 'array' &&
		isRecord(resolve(meta))
		? { data, meta }
		: undefined;
}

function successSchema(operation: SdkOperation): unknown {
	const response = Object.entries(operation.responses).find(([status]) =>
		/^2\d\d$/.test(status),
	)?.[1];

	return jsonContent(response?.content)?.schema;
}

interface ResponseName {
	readonly schema: string;
	readonly name: string;
}

function declareTypes(
	named: readonly NamedOperation[],
	registry: TypeRegistry,
	resolve: Dereference,
) {
	// A single record names the resource better than the other representations of it.
	for (const verb of ['show', 'create', 'update', 'replace', 'list']) {
		for (const { operation, namespace, name, resource } of named) {
			if (!resource || name !== verb || !namespace.length) {
				continue;
			}

			let schema = successSchema(operation);

			const page = pageSchema(schema, resolve);

			if (page) {
				registry.declare(['PaginationMeta'], page.meta);
				schema = page.data;
			}

			if (verb === 'list') {
				const list = resolve(schema);

				schema = isRecord(list) ? list.items : undefined;
			}

			registry.declare(resourceTypeNames(namespace), schema);
		}
	}

	// Other responses are named after their operation, before a request body can claim them.
	const responses = new Map<SdkOperation, ResponseName>();

	for (const { operation, namespace, name } of named) {
		const schema = successSchema(operation);

		if (schema === undefined || pageSchema(schema, resolve) || registry.isDeclared(schema)) {
			continue;
		}

		const declared = registry.declare([pascalCase([...namespace, name].join(' '))], schema, false);

		if (declared) {
			responses.set(operation, { schema: JSON.stringify(schema), name: declared });
		}
	}

	const inputs = new Map<SdkOperation, string>();

	// Earlier operations claim the shorter names; identical bodies then share them.
	const rank = ({ name }: NamedOperation) => ['create', 'update', 'replace'].indexOf(name) >>> 0;

	const byVerb = [...named].sort((left, right) => rank(left) - rank(right));

	for (const { operation, namespace, name, resource } of byVerb) {
		const content = Object.entries(operation.requestBody?.content ?? {}).find(
			([type, media]) =>
				!media['x-strata-raw-body'] &&
				(isJson(type) || mediaType(type) === 'application/x-www-form-urlencoded'),
		)?.[1];

		if (!content?.schema) {
			continue;
		}

		const bases = resource ? resourceTypeNames(namespace) : [];

		const action = pascalCase([...namespace, name].join(' '));

		const suffixes =
			name === 'create' || name === 'update'
				? ['Input', `${pascalCase(name)}Input`]
				: name === 'replace'
					? ['Input', 'UpdateInput', 'ReplaceInput']
					: [];

		const candidates = suffixes.flatMap((suffix) => bases.map((base) => `${base}${suffix}`));

		const input = registry.declare([...candidates, `${action}Input`], content.schema);

		if (input) {
			inputs.set(operation, input);
		}
	}

	return { inputs, responses };
}

/** Top-level field names of a request body, for the validation errors of an operation. */
function fieldNames(
	schema: unknown,
	components: Readonly<Record<string, unknown>>,
	ancestors = new Set<unknown>(),
): string[] {
	if (!isRecord(schema) || ancestors.has(schema)) {
		return [];
	}

	const next = new Set(ancestors).add(schema);

	const nested = [
		...(isLocalSchemaReference(schema.$ref)
			? [resolveLocalSchemaReference(schema.$ref, components)]
			: []),
		...[schema.allOf, schema.anyOf, schema.oneOf].filter(Array.isArray).flat(),
	];

	return [
		...new Set([
			...Object.keys(isRecord(schema.properties) ? schema.properties : {}),
			...nested.flatMap((child) => fieldNames(child, components, next)),
		]),
	];
}

type ResponseKind = 'json' | 'page' | 'text' | 'blob' | 'stream' | '';

/** How the client reads a body of this media type. */
function mediaKind(type: string): 'json' | 'text' | 'blob' | 'stream' {
	if (isJson(type)) {
		return 'json';
	}

	const name = mediaType(type);

	if (name === 'text/event-stream') {
		return 'stream';
	}

	return name.startsWith('text/') || name.endsWith('xml') ? 'text' : 'blob';
}

/** The type the client reads from a documented body, following its media types. */
function bodyTypes(
	content: Record<string, OpenApiMediaType> | undefined,
	registry: TypeRegistry,
	own?: ResponseName,
): string[] {
	const kinds = {
		stream: 'globalThis.ReadableStream<Uint8Array> | null',
		text: 'string',
		blob: 'globalThis.Blob',
	};

	return Object.entries(content ?? {}).map(([type, media]) => {
		const kind = mediaKind(type);

		if (kind !== 'json') {
			return kinds[kind];
		}

		return own && JSON.stringify(media.schema) === own.schema
			? own.name
			: registry.render(media.schema);
	});
}

/** What the client requires of each documented success response. */
function expectedResponses(operation: SdkOperation, resolve: Dereference) {
	return Object.entries(operation.responses)
		.filter(([status]) => /^2\d\d$/.test(status))
		.map(([status, response]): [string, ResponseKind] => {
			const kinds = new Set(
				Object.entries(response.content ?? {}).map(([type, media]): ResponseKind => {
					const kind = mediaKind(type);

					return kind === 'json' && pageSchema(media.schema, resolve) ? 'page' : kind;
				}),
			);

			const [kind = ''] = kinds;

			// A HEAD response has no body to check.
			return [status, kinds.size === 1 && operation.method !== 'head' ? kind : ''];
		});
}

function union(types: readonly string[]): string {
	return [...new Set(types)].join(' | ');
}

function successVariant(
	status: string,
	response: OpenApiResponse,
	registry: TypeRegistry,
	resolve: Dereference,
	own: ResponseName | undefined,
): string {
	const page = pageSchema(jsonContent(response.content)?.schema, resolve);

	if (page) {
		return `Success<${status}, ${registry.render(page.data)}> & { meta: ${registry.render(page.meta)} }`;
	}

	const types = bodyTypes(response.content, registry, own);

	const empty = status === '204' || status === '205' ? 'undefined' : 'unknown';

	return `Success<${status}, ${types.length ? union(types) : empty}>`;
}

function resultType(
	operation: SdkOperation,
	fields: readonly string[],
	registry: TypeRegistry,
	resolve: Dereference,
	own: ResponseName | undefined,
): string {
	const responses = Object.entries(operation.responses).filter(([status]) =>
		/^\d{3}$/.test(status),
	);

	const successes = responses
		.filter(([status]) => status.startsWith('2'))
		.map(([status, response]) => successVariant(status, response, registry, resolve, own));

	const errors = responses.filter(([status]) => !status.startsWith('2'));

	const bodies = new Map<string, string[]>();

	const validation: string[] = [];

	for (const [status, response] of errors) {
		const types = bodyTypes(response.content, registry);

		const body = types.length ? union(types) : 'unknown';

		if (status === '422') {
			const names = fields.map((field) => JSON.stringify(field)).join(' | ');

			validation.push(`ValidationFailure<${body}${names ? `, ${names}` : ''}>`);
		} else {
			bodies.set(body, [...(bodies.get(body) ?? []), status]);
		}
	}

	return [
		...(successes.length ? successes : ['Success<SuccessStatus, unknown>']),
		...validation,
		...[...bodies].map(
			([body, statuses]) =>
				`Failure<${statuses.join(' | ')}${body === 'unknown' ? '' : `, ${body}`}>`,
		),
		`OtherFailure<${errors.map(([status]) => status).join(' | ') || 'never'}>`,
	].join(' | ');
}

function queryParameters(operation: SdkOperation, spec: OpenApiSpec) {
	const parameters = operation.parameters?.filter((parameter) => parameter.in === 'query') ?? [];

	const requirements = operation.security ?? [];

	const authNames = new Set<string>();

	for (const [key, scheme] of Object.entries(spec.components.securitySchemes)) {
		if (
			!requirements.some((requirement) => Object.hasOwn(requirement, key)) ||
			!isRecord(scheme) ||
			scheme.in !== 'query' ||
			typeof scheme.name !== 'string'
		) {
			continue;
		}

		const { name } = scheme;

		authNames.add(name);

		if (!parameters.some((parameter) => parameter.name === name)) {
			parameters.push({
				name,
				in: 'query',
				required: requirements.every((requirement) => Object.hasOwn(requirement, key)),
				schema: { type: 'string' },
			});
		}
	}

	return parameters.map((parameter) => {
		const serialization = sdkQuerySerialization(
			parameter,
			spec.components.schemas,
			operation.label,
		);

		if (serialization !== 'scalar' && authNames.has(parameter.name)) {
			throw new Error(
				`Cannot generate TypeScript SDK for ${operation.label} query parameter ${JSON.stringify(parameter.name)}: query authentication requires a scalar parameter.`,
			);
		}

		return { ...parameter, serialization };
	});
}

/** The body argument's type and the expression that encodes it. */
function requestBody(
	operation: SdkOperation,
	declared: string | undefined,
	spec: OpenApiSpec,
	registry: TypeRegistry,
) {
	const entries = Object.entries(operation.requestBody?.content ?? {});

	const fallback = entries.find(([type]) => type === 'application/json') ?? entries[0];

	if (!fallback) {
		return undefined;
	}

	const variants = entries.map(([type, media]) => {
		const raw = media['x-strata-raw-body'];

		const json = !raw && isJson(type);

		const urlEncoded = !raw && mediaType(type) === 'application/x-www-form-urlencoded';

		const literal = JSON.stringify(type);

		if (urlEncoded) {
			const label = `Cannot generate TypeScript SDK for ${operation.label} ${type} body`;

			if (Object.keys(media.encoding ?? {}).length) {
				throw new Error(`${label}: custom field encoding requires x-strata-raw-body.`);
			}

			if (sdkFormShape(media.schema, spec.components.schemas ?? {}) !== 'object') {
				throw new Error(
					`${label}: expected an object with scalar fields. Use x-strata-raw-body for caller-encoded bytes.`,
				);
			}
		}

		if (json || urlEncoded) {
			const encoder = json ? 'json' : 'form';

			return {
				type,
				input: type === fallback[0] && declared ? declared : registry.render(media.schema),
				encoder,
				encode: `$${encoder}(body${type === 'application/json' ? '' : `, ${literal}`})`,
			};
		}

		if (mediaType(type) === 'multipart/form-data' && !raw) {
			return {
				type,
				input: 'globalThis.FormData | { [name: string]: string | globalThis.Blob | undefined }',
				encoder: 'multipart',
				encode: '$multipart(body)',
			};
		}

		return {
			type,
			input: 'globalThis.BodyInit',
			encoder: 'raw',
			// The platform writes the multipart boundary.
			encode:
				mediaType(type) === 'multipart/form-data' ? '$raw(body, "")' : `$raw(body, ${literal})`,
		};
	});

	let encode = variants.find(({ type }) => type === fallback[0])?.encode ?? '';

	for (const variant of variants) {
		if (variant.type !== fallback[0]) {
			const form =
				mediaType(variant.type) === 'multipart/form-data'
					? ' || body instanceof globalThis.FormData'
					: '';

			encode = `options?.contentType === ${JSON.stringify(variant.type)}${form} ? ${variant.encode} : ${encode}`;
		}
	}

	const contentTypes = (selected: typeof variants) =>
		union(selected.map(({ type }) => JSON.stringify(type)));

	const multipart = variants.filter(({ type }) => mediaType(type) === 'multipart/form-data');

	const others = variants.filter((variant) => !multipart.includes(variant));

	// A multipart body has its own shape, so it is typed together with its content type.
	const groups =
		multipart.length && others.length
			? [others, multipart].map((selected) => ({
					type: union([
						...selected.map(({ input }) => input),
						...(selected === others ? ['globalThis.FormData'] : []),
					]),
					contentType: contentTypes(selected),
					optional: selected.some(({ type }) => type === fallback[0]),
				}))
			: undefined;

	return {
		required: operation.requestBody?.required === true,
		type: union(variants.map(({ input }) => input)),
		contentType: variants.length > 1 ? contentTypes(variants) : undefined,
		groups,
		encoders: variants.map(({ encoder }) => encoder),
		encode,
	};
}

const reservedArguments = new Set(
	'arguments await body break case catch class const continue debugger default delete do else enum eval export extends false finally for form function if implements import in instanceof interface json let new null options package private protected public raw request return static super switch this throw true try typeof var void while with yield'.split(
		' ',
	),
);

function pathArguments(operation: SdkOperation, registry: TypeRegistry) {
	const used = new Set<string>();

	return Array.from(operation.path.matchAll(/\{([^{}]+)\}/g), ([, name = '']) => {
		const base = camelCase(name).replace(/^(?=\d|$)/, 'param');

		let argument = reservedArguments.has(base) ? `${base}Param` : base;

		for (let suffix = 2; used.has(argument); suffix++) {
			argument = `${base}${suffix}`;
		}

		used.add(argument);

		const schema = operation.parameters?.find(
			(parameter) => parameter.in === 'path' && parameter.name === name,
		)?.schema;

		const type = registry.render(schema);

		return { argument, type: type === 'unknown' ? 'string' : type };
	});
}

function objectType(
	parameters: ReadonlyArray<{ name: string; required?: boolean; schema?: unknown }>,
	registry: TypeRegistry,
): string[] {
	return parameters.map(({ name, required, schema }) => {
		const type = registry.render(schema);

		return sdkProperty(name, type === 'unknown' ? 'string' : type, required === true);
	});
}

/** Browsers set these themselves and refuse them from scripts. */
const browserHeaders = new Set(['origin', 'cookie']);

function renderMethod(
	{ operation, name }: NamedOperation,
	declared: ReturnType<typeof declareTypes>,
	spec: OpenApiSpec,
	registry: TypeRegistry,
	resolve: Dereference,
) {
	const body = requestBody(operation, declared.inputs.get(operation), spec, registry);

	const path = pathArguments(operation, registry);

	const query = queryParameters(operation, spec);

	const documented = operation.parameters?.filter((parameter) => parameter.in === 'header') ?? [];

	const ifMatch = documented.find((parameter) => parameter.name.toLowerCase() === 'if-match');

	const headers = documented
		.filter((parameter) => parameter !== ifMatch)
		.map((parameter) =>
			browserHeaders.has(parameter.name.toLowerCase())
				? { ...parameter, required: false }
				: parameter,
		);

	const requiredHeaders = headers.some((parameter) => parameter.required);

	const headerType = headers.length
		? `{ ${[...objectType(headers, registry), '[name: string]: string | number | boolean | undefined'].join('; ')} }`
		: undefined;

	const requiredQuery = query.some((parameter) => parameter.required);

	const options = [
		`CallOptions${headerType ? `<${headerType}>` : ''}`,
		...(requiredHeaders ? [`{ headers: ${headerType} }`] : []),
		...(query.length
			? [`{ query${requiredQuery ? '' : '?'}: { ${objectType(query, registry).join('; ')} } }`]
			: []),
		// A required validator may be undefined: the server then answers with a typed failure.
		...(ifMatch
			? [
					`{ ifMatch${ifMatch.required ? '' : '?'}: string${ifMatch.required ? ' | undefined' : ''} }`,
				]
			: []),
	].join(' & ');

	const requiredOptions = requiredQuery || requiredHeaders || ifMatch?.required === true;

	const signature = (type: string, contentType: string | undefined, optional: boolean) => {
		const own = contentType
			? `${options} & { contentType${optional ? '?' : ''}: ${contentType} }`
			: options;

		const optionsRequired = requiredOptions || !optional;

		return [
			...(body
				? [
						body.required || !optional
							? `body: ${type}`
							: optionsRequired
								? `body: ${type} | undefined`
								: `body?: ${type}`,
					]
				: []),
			`options${optionsRequired ? '' : '?'}: ${own}`,
		].join(', ');
	};

	const groups = body?.groups;

	const parameters = [
		...path.map(({ argument, type }) => `${argument}: ${type}`),
		groups
			? `...[body, options]: ${groups.map((group) => `[${signature(group.type, group.contentType, group.optional)}]`).join(' | ')}`
			: signature(body?.type ?? '', body?.contentType, true),
	];

	let url = JSON.stringify(operation.path);

	if (path.length) {
		// Odd parts are placeholders; the rest is literal text of a template literal.
		const parts = operation.path.split(/(\{[^{}]+\})/).map((part, index) => {
			const argument = index % 2 ? path[(index - 1) / 2]?.argument : undefined;

			return argument ? `\${$segment(${argument})}` : part.replace(/[`\\$]/g, '\\$&');
		});

		url = `\`${parts.join('')}\``;
	}

	if (query.length) {
		const styles = query.map(
			(parameter) =>
				`[${JSON.stringify(parameter.name)}, ${JSON.stringify(parameter.serialization)}, ${parameter.required === true}]`,
		);

		url += ` + $query(options${requiredOptions ? '' : '?'}.query, [${styles.join(', ')}])`;
	}

	const expected = expectedResponses(operation, resolve).map(
		([status, kind]) => `${status}: ${JSON.stringify(kind)}`,
	);

	const input = [
		`method: ${JSON.stringify(operation.method.toUpperCase())}`,
		`path: ${url}`,
		'options',
		...(body ? [`payload: ${body.encode}`] : []),
		...(expected.length ? [`expect: { ${expected.join(', ')} }`] : []),
	].join(', ');

	const fields = jsonContent(operation.requestBody?.content)?.schema;

	const summary = operation.summary ?? operation.description;

	const comment = summary ? `/** ${summary.replace(/\*\//g, '* /').replace(/\s+/g, ' ')} */\n` : '';

	const key = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);

	return {
		text: `${comment}async ${key}(${parameters.join(', ')}): Promise<${resultType(operation, fieldNames(fields, spec.components.schemas ?? {}), registry, resolve, declared.responses.get(operation))}> {
	return $call(request, { ${input} });
},`,
		encoders: body?.encoders ?? [],
		segment: path.length > 0,
		query: query.length > 0,
	};
}

interface ClientNode {
	readonly methods: string[];
	readonly children: Map<string, ClientNode>;
}

function renderNode(node: ClientNode): string {
	const children = [...node.children].map(
		([name, child]) =>
			`${/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)}: {\n${indent(renderNode(child))}\n},`,
	);

	return [...node.methods, ...children].join('\n');
}

function indent(text: string): string {
	return text.replace(/^(?=.)/gm, '\t');
}

function csrfEndpoint(
	operations: readonly SdkOperation[],
	resolve: Dereference,
): string | undefined {
	return operations.find((operation) => {
		const schema = resolve(successSchema(operation));

		return (
			operation.method === 'get' &&
			operation.path.endsWith('/csrf') &&
			isRecord(schema) &&
			isRecord(schema.properties) &&
			schema.properties.token !== undefined
		);
	})?.path;
}

/** Render the dependency-free TypeScript client of an OpenAPI document. */
function renderTypeScriptSdk(spec: OpenApiSpec, prefix = apiPrefix({})): string {
	const operations = sdkOperations(spec);

	const registry = createTypeRegistry(spec.components.schemas ?? {});

	const resolve: Dereference = (schema) => dereferenceSchema(schema, spec.components.schemas ?? {});

	const named = sdkNames(operations, prefix, resolve);

	const declared = declareTypes(named, registry, resolve);

	const root: ClientNode = { methods: [], children: new Map() };

	const encoders = new Set<string>();

	let segment = false;

	let query = false;

	for (const operation of named) {
		const method = inContext(operation.operation.label, () =>
			renderMethod(operation, declared, spec, registry, resolve),
		);

		let node = root;

		for (const part of operation.namespace) {
			const child = node.children.get(part) ?? { methods: [], children: new Map() };

			node.children.set(part, child);
			node = child;
		}

		node.methods.push(method.text);

		for (const encoder of method.encoders) {
			encoders.add(encoder);
		}

		segment ||= method.segment;
		query ||= method.query;
	}

	const csrfPath = csrfEndpoint(operations, resolve);

	const transport = csrfPath
		? `if (options.csrf && options.token !== undefined) {
	throw new TypeError('Pass token for bearer requests or csrf for a cookie session, not both.');
}
if (options.csrf && new globalThis.Headers(options.headers).has('Authorization')) {
	throw new TypeError('A cookie session takes no Authorization header: pass token instead of csrf for bearer requests.');
}
const transport = $createTransport(options);
const request = options.csrf ? $withCsrf(transport, ${[csrfPath, CSRF_HEADER, CSRF_MISMATCH_CODE].map((value) => JSON.stringify(value)).join(', ')}) : transport;`
		: 'const request = $createTransport(options);';

	return [
		'// Generated by `strata openapi:generate --sdk`. Do not edit.\n',
		sdkResultTypes(),
		sdkClientOptions(csrfPath !== undefined),
		...registry.aliases(),
		sdkRuntime({
			operations: named.length > 0,
			csrf: csrfPath !== undefined,
			segment,
			query,
			encoders,
		}),
		`export function createClient(options: ClientOptions = {}) {
${indent(transport)}

	return {
		/** Send any request with the client's base URL, credentials and CSRF handling. */
		request,
${indent(indent(renderNode(root)))}
	};
}

export type Client = ReturnType<typeof createClient>;
`,
	].join('\n');
}

export { renderTypeScriptSdk };
