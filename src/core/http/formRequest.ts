import { ForbiddenError } from '../errors/http';
import type { OpenApiSchema } from '../openapi/registeredRoute';
import {
	type DatabaseRules,
	validateDatabaseRules,
	type ValidatedObject,
	validateObject,
	validationObjectSchema,
	type ValidationSchema,
} from '../validation/rules';

import { shapeFormValues } from './formValues';
import { getQueryParams, parseJsonBody } from './validation';

interface FormRequestClass<T extends FormRequest<unknown> = FormRequest<unknown>> {
	new (): T;
	readonly schema?: OpenApiSchema;
}

const NO_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

abstract class FormRequest<TOutput> {
	/** Override for custom parsers; rules-based subclasses inherit the derived schema. */
	static readonly schema: OpenApiSchema | undefined;

	static rules<const TSchema extends ValidationSchema>(
		schema: TSchema,
	): FormRequestClass<SchemaFormRequest<TSchema>> & { readonly schema: OpenApiSchema } {
		return FormRequest.schemaRequest(schema, FormRequest.readJsonPayload);
	}

	protected static schemaRequest<const TSchema extends ValidationSchema>(
		schema: TSchema,
		readPayload: (request: Request) => Promise<unknown>,
	): FormRequestClass<SchemaFormRequest<TSchema>> & { readonly schema: OpenApiSchema } {
		return class extends SchemaFormRequest<TSchema> {
			static override get schema(): OpenApiSchema {
				return validationObjectSchema(schema);
			}

			constructor() {
				super(schema, readPayload);
			}
		};
	}

	protected prepareForValidation(payload: unknown, _request: Request): unknown {
		return payload;
	}

	protected afterValidation(_values: TOutput, _request: Request): void | Promise<void> {}

	authorize(_request: Request): boolean | Promise<boolean> {
		return true;
	}

	protected abstract parse(payload: unknown): TOutput;

	/** Nothing to wait for unless the request has files. */
	protected verifyFiles(_values: TOutput): Promise<void> | undefined {
		return undefined;
	}

	/** `params` are those of the route, such as the `id` of the record an update is for. */
	protected databaseRules(
		_request: Request,
		_params: Readonly<Record<string, string>>,
	): DatabaseRules<TOutput> | undefined {
		return undefined;
	}

	validatePayload(payload: unknown): TOutput {
		return this.parse(payload);
	}

	private static readJsonPayload(request: Request): Promise<unknown> {
		return parseJsonBody(
			request,
			(payload) => payload,
			'Content-Type must identify a JSON body. To read a form, extend WebFormRequest.',
		);
	}

	protected readPayload(request: Request): Promise<unknown> {
		return FormRequest.readJsonPayload(request);
	}

	async validate(request: Request): Promise<TOutput> {
		if ((await this.authorize(request)) !== true) {
			throw new ForbiddenError();
		}

		const payload = this.validatePayload(
			await this.prepareForValidation(await this.readPayload(request), request),
		);

		const files = this.verifyFiles(payload);

		if (files) {
			await files;
		}

		const rules = this.databaseRules(request, Reflect.get(request, 'params') ?? NO_PARAMS);

		if (rules) {
			await validateDatabaseRules(payload, rules);
		}

		await this.afterValidation(payload, request);

		return payload;
	}
}

async function inOrder(checks: readonly (() => Promise<void>)[]): Promise<void> {
	for (const check of checks) {
		await check();
	}
}

class SchemaFormRequest<TSchema extends ValidationSchema> extends FormRequest<
	ValidatedObject<TSchema>
> {
	constructor(
		private readonly schema: TSchema,
		private readonly decode: (request: Request) => Promise<unknown>,
	) {
		super();
	}

	protected override readPayload(request: Request): Promise<unknown> {
		return this.decode(request);
	}

	protected override parse(payload: unknown): ValidatedObject<TSchema> {
		return validateObject(payload, this.schema);
	}

	/** File contents are read asynchronously, so they are checked after the other rules. */
	protected override verifyFiles(values: ValidatedObject<TSchema>): Promise<void> | undefined {
		const checks: (() => Promise<void>)[] = [];

		for (const [field, definition] of Object.entries(this.schema)) {
			const value: unknown = Reflect.get(values, field);

			for (const rule of 'rules' in definition ? definition.rules : definition) {
				if (value instanceof File && 'verify' in rule && typeof rule.verify === 'function') {
					const { verify } = rule;

					checks.push(() => verify(value, field));
				}
			}
		}

		return checks.length ? inOrder(checks) : undefined;
	}
}

abstract class QueryFormRequest<TOutput> {
	/** What the query may hold, as OpenAPI documents it; rules-based subclasses derive it. */
	static readonly schema: OpenApiSchema | undefined;

	/**
	 * A query class over `schema`. Query values are text, like those of a form; a field that was
	 * not sent stays absent.
	 */
	static rules<const TSchema extends ValidationSchema>(
		schema: TSchema,
	): (new () => SchemaQueryRequest<TSchema>) & { readonly schema: OpenApiSchema } {
		return class extends SchemaQueryRequest<TSchema> {
			static override get schema(): OpenApiSchema {
				return validationObjectSchema(schema);
			}

			constructor() {
				super(schema);
			}
		};
	}

	validate(request?: Request): TOutput {
		return this.parseQuery(request);
	}

	protected abstract parseQuery(request?: Request): TOutput;
}

class SchemaQueryRequest<TSchema extends ValidationSchema> extends QueryFormRequest<
	ValidatedObject<TSchema>
> {
	constructor(private readonly schema: TSchema) {
		super();
	}

	protected override parseQuery(request?: Request): ValidatedObject<TSchema> {
		const params = getQueryParams(request);

		const values = Object.fromEntries(
			[...new Set(params.keys())].map((name) => [name, params.getAll(name)]),
		);

		return validateObject(shapeFormValues(values, this.schema, { checkboxes: false }), this.schema);
	}
}

export type { FormRequestClass };
export { FormRequest, QueryFormRequest };

/**
 * The handler of a route that only validates, such as `post(path, validationEndpoint(StoreOrder))`:
 * a separate authenticated, throttled POST that never invokes a write handler.
 */
export function validationEndpoint(form: FormRequestClass) {
	return async ({ request }: { readonly request: Request }) => {
		await new form().validate(request);

		return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
	};
}
