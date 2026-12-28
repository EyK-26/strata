import { BadRequestError, HttpError } from '../errors/http';

import { recordSubmittedForm } from './formState';

interface FormDataLike<T = unknown> {
	entries(): Iterable<[string, T]>;
}

interface FormBodyOptions {
	/** Preserve every entry as an array, including single text fields and File entries. */
	preserveRepeated?: boolean;
}

type PreservedFormValues = Record<string, (string | File)[]>;

function parseFormBody(
	request: Request,
	options: { preserveRepeated: true },
): Promise<PreservedFormValues>;
function parseFormBody(
	request: Request,
	options?: { preserveRepeated?: false },
): Promise<Record<string, string>>;
function parseFormBody(
	request: Request,
	options: FormBodyOptions,
): Promise<Record<string, string> | PreservedFormValues>;
async function parseFormBody(
	request: Request,
	options: FormBodyOptions = {},
): Promise<Record<string, string> | PreservedFormValues> {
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

		return options.preserveRepeated === true
			? formDataToRepeatedRecord(form)
			: formDataToRecord(form);
	} catch (error) {
		if (error instanceof HttpError) {
			throw error;
		}

		throw new BadRequestError('Request body must be valid form data.');
	}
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

export type { FormBodyOptions, PreservedFormValues };
export { formDataToRecord, formDataToRepeatedRecord, parseFormBody };
