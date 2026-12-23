import { ValidationError } from '../errors/http';
import { parseMultipartUpload, validateUploadFile } from '../http/parseMultipartUpload';
import { assertUploadLimit } from '../http/uploadLimit';
import { DEFAULT_MAX_UPLOAD_BYTES, isAllowedMimeType } from '../http/uploads';
import { transformImageContents } from '../media/imageTransform';

type Limits = { maxBytes?: number };

function invalid(field: string, message: string) {
	return new ValidationError('The given data was invalid.', { [field]: [message] });
}

/** An asynchronous rule for one multipart part or a bounded File, after authorization. */
export function fileRule({
	types,
	maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
}: Limits & { types: readonly string[] }) {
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

/** Decode the image under Bun's pixel ceiling. Return fresh encoded bytes, never the original container. */
export function imageRule({
	maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
	maxWidth = 4096,
	maxHeight = 4096,
}: Limits & { maxWidth?: number; maxHeight?: number } = {}) {
	if (![maxWidth, maxHeight].every((n) => Number.isSafeInteger(n) && n >= 1 && n <= 4096)) {
		throw new RangeError('Expected image dimensions from 1 to 4096.');
	}

	const read = fileRule({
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
			throw invalid(field, 'Encoded image exceeds the byte limit.');
		}

		return image;
	};
}
