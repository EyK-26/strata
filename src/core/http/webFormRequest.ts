import type { ValidationSchema } from '../validation/rules';

import { FormRequest } from './formRequest';
import { shapeFormValues } from './formValues';
import { formDataToRepeatedRecord, parseFormBody, readFormBody } from './parseFormBody';
import { parseJsonBody } from './validation';

function isJsonRequest(request: Request): boolean {
	const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();

	return mediaType === 'application/json' || mediaType?.match(/^application\/[^/]+\+json$/) != null;
}

function readJson(request: Request): Promise<unknown> {
	return parseJsonBody(request, (body) => body);
}

abstract class WebFormRequest<TOutput> extends FormRequest<TOutput> {
	static override rules<const TSchema extends ValidationSchema>(
		schema: TSchema,
	): ReturnType<typeof FormRequest.rules<TSchema>> {
		return WebFormRequest.schemaRequest(schema, async (request) =>
			isJsonRequest(request)
				? readJson(request)
				: shapeFormValues(formDataToRepeatedRecord(await readFormBody(request)), schema, {
						checkboxes: true,
					}),
		);
	}

	protected override readPayload(request: Request): Promise<unknown> {
		return isJsonRequest(request) ? readJson(request) : parseFormBody(request);
	}
}

export { WebFormRequest };
