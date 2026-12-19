import type { ValidationSchema } from '@getstrata/core/validation/rules';

import { FormRequest } from './formRequest';
import { type FormBodyOptions, parseFormBody } from './parseFormBody';
import { parseJsonBody } from './validation';

function readWebPayload(request: Request, preserveRepeated: boolean): Promise<unknown> {
	const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();

	return mediaType === 'application/json' || mediaType?.match(/^application\/[^/]+\+json$/)
		? parseJsonBody(request, (body) => body)
		: parseFormBody(request, { preserveRepeated });
}

abstract class WebFormRequest<TOutput> extends FormRequest<TOutput> {
	readonly #preserveRepeated: boolean;

	constructor(options: FormBodyOptions = {}) {
		super();
		this.#preserveRepeated = options.preserveRepeated === true;
	}

	static override rules<const TSchema extends ValidationSchema>(
		schema: TSchema,
	): ReturnType<typeof FormRequest.rules<TSchema>> {
		return WebFormRequest.schemaRequest(schema, (request) => readWebPayload(request, true));
	}

	protected override readPayload(request: Request): Promise<unknown> {
		return readWebPayload(request, this.#preserveRepeated);
	}
}

export { WebFormRequest };
