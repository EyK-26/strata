import { ForbiddenError } from '@getstrata/core/errors/http';
import {
	type DatabaseRules,
	validateDatabaseRules,
	type ValidatedObject,
	validateObject,
	validationObjectSchema,
	type ValidationSchema,
} from '@getstrata/core/validation/rules';

import type { OpenApiSchema } from '../openapi/registeredRoute';

import { parseJsonBody } from './validation';

interface FormRequestClass<T extends FormRequest<unknown> = FormRequest<unknown>> {
	new (): T;
	readonly schema?: OpenApiSchema;
}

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

	protected databaseRules(_request: Request): DatabaseRules<TOutput> | undefined {
		return undefined;
	}

	validatePayload(payload: unknown): TOutput {
		return this.parse(payload);
	}

	private static readJsonPayload(request: Request): Promise<unknown> {
		return parseJsonBody(request, (payload) => payload);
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

		const rules = this.databaseRules(request);

		if (rules) {
			await validateDatabaseRules(payload, rules);
		}

		await this.afterValidation(payload, request);

		return payload;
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
}

abstract class QueryFormRequest<TOutput> {
	validate(request?: Request): TOutput {
		return this.parseQuery(request);
	}

	protected abstract parseQuery(request?: Request): TOutput;
}

export type { FormRequestClass, SchemaFormRequest };
export { FormRequest, QueryFormRequest };

/** Register as a separate authenticated, throttled POST action. Never invokes a write handler. */
export function validationEndpoint(form: FormRequestClass) {
	return async (request: Request) => {
		await new form().validate(request);

		return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
	};
}
