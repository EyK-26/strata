import { HttpError, ValidationError } from '../errors/http';
import { parseMultipartUpload, validateUploadFile } from '../http/parseMultipartUpload';
import { assertUploadLimit } from '../http/uploadLimit';
import { DEFAULT_MAX_UPLOAD_BYTES, isAllowedMimeType } from '../http/uploads';
import { byteSize, frameworkText } from '../language/language';
import { transformImageContents } from '../media/imageTransform';

import type { ValidationRule, ValueValidationRule } from './rules';

type Limits = { maxBytes?: number };

type FileValidationRule = ValueValidationRule<File, 'file'> & {
	verify(file: File, field: string): Promise<void>;
};

function invalid(field: string, message: string) {
	return new ValidationError('The given data was invalid.', { [field]: [message] });
}

type FilePolicy = Limits & { types: readonly string[] };

/** Read and check one multipart part or a bounded File, after authorization. */
export function fileReader({ types, maxBytes = DEFAULT_MAX_UPLOAD_BYTES }: FilePolicy) {
	const allowed = new Set(types);

	if (
		!allowed.size ||
		[...allowed].some(
			(type) =>
				!isAllowedMimeType(type) || type !== type.trim().toLowerCase() || type.includes(';'),
		)
	) {
		throw new TypeError('Expected a non-empty list of allowed MIME types.');
	}

	assertUploadLimit(maxBytes);

	const policy = { maxBytes, allowUnknownMime: false };

	return async (input: Request | File, field = 'file') => {
		const file =
			input instanceof Request
				? await parseMultipartUpload(input, field, policy)
				: await validateUploadFile(input, field, policy);

		if (!allowed.has(file.mimeType)) {
			throw invalid(field, 'This file type is not accepted.');
		}

		return file;
	};
}

/**
 * A file field of a request class (`rule.file`); the validated input holds the `File`. Its declared type and
 * size are checked with the other rules, and its content before the request is accepted.
 */
export function fileRule(policy: FilePolicy): FileValidationRule {
	const read = fileReader(policy);

	const { types, maxBytes = DEFAULT_MAX_UPLOAD_BYTES } = policy;

	const rule: ValidationRule = (value, field) => {
		if (value === undefined || value === null) {
			return undefined;
		}

		if (!(value instanceof File) || value.size === 0) {
			return frameworkText('":field" must be a file that is not empty.', { field });
		}

		if (value.size > maxBytes) {
			return frameworkText('":field" must not be larger than :max.', {
				field,
				max: byteSize(maxBytes),
			});
		}

		return types.includes(value.type.split(';', 1)[0] ?? '')
			? undefined
			: frameworkText('":field" has a file type that is not accepted.', { field });
	};

	return Object.assign(rule, {
		valueKind: 'file' as const,
		normalize: (value: unknown) => (value instanceof File ? value : undefined),
		schema: { type: 'string', format: 'binary' } as const,
		async verify(file: File, field: string): Promise<void> {
			try {
				await read(file, field);
			} catch (error) {
				// A refusal of the field already says why.
				if (error instanceof ValidationError) {
					throw error;
				}

				if (error instanceof HttpError && error.status < 500) {
					throw invalid(field, error.message);
				}

				throw error;
			}
		},
	});
}

/** Decode the image under Bun's pixel ceiling. Return fresh encoded bytes, never the original container. */
export function imageReader({
	maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
	maxWidth = 4096,
	maxHeight = 4096,
}: Limits & { maxWidth?: number; maxHeight?: number } = {}) {
	if (![maxWidth, maxHeight].every((n) => Number.isSafeInteger(n) && n >= 1 && n <= 4096)) {
		throw new RangeError('Expected image dimensions from 1 to 4096.');
	}

	const read = fileReader({
		types: ['image/jpeg', 'image/webp', 'image/gif', 'image/png'],
		maxBytes,
	});

	return async (input: Request | File, field = 'image') => {
		const file = await read(input, field);

		const image = await transformImageContents(file.contents, {
			contentType: file.mimeType,
			maxInputWidth: maxWidth,
			maxInputHeight: maxHeight,
		}).catch((error: unknown) => {
			throw invalid(
				field,
				error instanceof RangeError ? 'Image dimensions exceed the limit.' : 'Invalid image.',
			);
		});

		if (image.body.byteLength > maxBytes) {
			throw invalid(field, 'The image file is too large.');
		}

		return image;
	};
}
