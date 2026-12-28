import { BadRequestError, HttpError } from '../errors/http';

import { recordSubmittedForm } from './formState';

interface FormDataLike<T = unknown> {
	entries(): Iterable<[string, T]>;
}

type PreservedFormValues = Record<string, (string | File)[]>;

/** The submitted form, kept so that a refusal of it can be rendered with what was sent. */
async function readFormBody(request: Request): ReturnType<Request['formData']> {
	const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();

	if (
		contentType !== 'application/x-www-form-urlencoded' &&
		contentType !== 'multipart/form-data'
	) {
		throw new BadRequestError('Expected a form submission.');
	}

	try {
		const form = await request.formData();

		recordSubmittedForm(request, form.entries());

		return form;
	} catch (error) {
		if (error instanceof HttpError) {
			throw error;
		}

		throw new BadRequestError('Request body must be valid form data.');
	}
}

/** The last text value of each submitted field. */
async function parseFormBody(request: Request): Promise<Record<string, string>> {
	return formDataToRecord(await readFormBody(request));
}

/** The last text value of each field; files are left out. */
function formDataToRecord(formData: FormDataLike): Record<string, string> {
	const values = new Map<string, string>();

	for (const [key, value] of formData.entries()) {
		if (typeof value === 'string') {
			values.set(key, value);
		}
	}

	return Object.fromEntries(values);
}

/** Every value of each field, in order. Bun types `FormData` entries as text; a file is one too. */
function formDataToRepeatedRecord(formData: FormData): PreservedFormValues;
function formDataToRepeatedRecord<T>(formData: FormDataLike<T>): Record<string, T[]>;
function formDataToRepeatedRecord<T>(formData: FormDataLike<T>): Record<string, T[]> {
	const values = new Map<string, T[]>();

	for (const [key, value] of formData.entries()) {
		const entries = values.get(key);

		if (entries) {
			entries.push(value);
		} else {
			values.set(key, [value]);
		}
	}

	return Object.fromEntries(values);
}

export type { PreservedFormValues };
export { formDataToRecord, formDataToRepeatedRecord, parseFormBody, readFormBody };
