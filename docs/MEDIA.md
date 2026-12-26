# Uploads and images

Keep upload actions in controllers and their authorization in the route/request
boundary. Storage is an injected capability; applications do not need a media
repository, a global disk facade or a new base controller.

## Store an uploaded file

Read the file with `fileReader` after authentication, CSRF (for browser sessions), authorization
and tenant checks, then write it through the storage service.

```ts
import { type ModuleServices } from '@getstrata/framework/application';
import { STORAGE_TOKEN } from '@getstrata/framework/services';
import { fileReader } from '@getstrata/framework/validation';

const documentReader = fileReader({ types: ['application/pdf'], maxBytes: 4 * 1024 * 1024 });

export async function storeDocument(request: Request, services: ModuleServices) {
	const upload = await documentReader(request, 'document');
	const key = `documents/${crypto.randomUUID()}`;
	await services.resolve(STORAGE_TOKEN).put(key, upload.contents, { signal: request.signal });
	// Save key + upload.fileName + upload.mimeType with the authorized application record.
	return key;
}
```

Declare `request: { maxBodyBytes: 4 * 1024 * 1024 + 64 * 1024 }` on this route. The regular
route limit is 1 MiB. The reader's `maxBytes` limits file bytes (5 MiB by default), while the
route limit includes the multipart envelope. A route can also use
`request: { maxBodyBytes: 'upload' }` and configure the total in `MAX_UPLOAD_BYTES`.

Do not use the client filename as a storage path. Keep the returned MIME type and a sanitized
display name in your application record, and use an explicit safe Content-Type and
Content-Disposition when serving a download. Authorization and record creation remain
application responsibilities; storage and SQL writes are not a distributed transaction.

The reader accepts one file in the named field, with optional text fields, and refuses a second
file with 400. It holds the file in memory, within `maxBytes`. When a form has text inputs that
belong to the same action, declare a request class with `rule.file` instead (see
[file and image validation](#file-and-image-validation)); its validated `File` can be passed to
`writeStream` of the storage service.

## Content validation

Uploads are checked for supported JPEG, PNG, GIF, WebP, PDF and ZIP signatures
against the declared MIME type. Plain text, CSV and JSON must be valid UTF-8 text
without binary control characters. UTF-8 sequences can cross stream chunks.
Unknown binary content, declared as `application/octet-stream` or with no MIME type,
is refused unless the upload policy sets `allowUnknownMime`. Generated applications
set it from `UPLOAD_ALLOW_UNKNOWN_MIME`, which is off unless it is exactly `true`.
Production startup refuses `UPLOAD_ALLOW_UNKNOWN_MIME=true`.

These checks classify bytes; they do not establish document safety, validate an
entire PDF/archive, parse JSON/CSV semantics, detect polyglots or scan malware.
Apply domain validation after upload. Images passed through the transform API
also undergo native image decoding and input-format verification.

Mislabeled binary content and invalid text are refused, so tests need correct MIME
declarations and real file bytes.

## Transform an image with Bun

```ts
import { transformImageContents } from '@getstrata/framework/storage';

const image = await transformImageContents(upload.contents, {
	contentType: upload.mimeType,
	width: 800,
	height: 600,
	fit: 'inside',
	format: 'webp',
	quality: 80,
});
const key = `thumbnails/${crypto.randomUUID()}.webp`;
await services.resolve(STORAGE_TOKEN).put(key, image.body);
// image.contentType, image.width and image.height describe the output.
```

The example uses the upload and storage service of the handler above. The transform is independent of HTTP, storage and database code, so
it can also run inside an application job with explicitly supplied input.

`transformImageContents(contents, options)` uses `Bun.Image` directly:

- Width-only or height-only resizing preserves aspect ratio. With both dimensions,
  `inside` fits within the box and `fill` stretches to it. `fill` does not crop.
- Enlargement is disabled by default; opt in with `withoutEnlargement: false`.
- JPEG, PNG and WebP output are supported. `quality` is an integer from 1 to 100
  for JPEG/WebP; PNG is lossless and rejects a quality option.
- Output defaults to the detected input format; GIF becomes a first-frame JPEG.
  Animation preservation is not provided.
- `contentType`, when supplied, asserts the actual input format. `format` selects
  output independently. Invalid/unsupported data rejects through the native decoder.
- Encoded input/output are limited to 8 MiB, decoded input to 16,777,216 pixels,
  and requested/computed output dimensions to 4096 per edge. Native decode limits
  apply before pixel decoding. Caller-provided input bytes are snapshotted.

Crop, watermark, animation and format support beyond Bun's supported operations
are not emulated. There is no additional image library or external service.
Transforms intentionally decode bounded images in memory; concurrent workloads
still need application-level scheduling. No production S3 qualification or
end-to-end throughput/memory performance claim is implied by the contract tests.

## File and image validation

In a request class, `rule.file` declares a file field. The validated input holds
the `File`. The declared type and size are checked with the other rules, and the
content before the request is accepted. An input nothing was chosen for is
treated as absent.

```ts
class UpdateProject extends WebFormRequest.rules({
	cover: [rule.file({ types: ['image/png'], maxBytes: 500_000 })],
}) {}
```

Import `fileReader` and `imageReader` from
`@getstrata/framework/validation`. The two readers are async validators that accept a multipart Request or a File. Run them after
authorization, outside the synchronous JSON rules. A reader reads one file and enforces the byte limit before decoding. The type list narrows the
framework allowlist. It does not enable unrecognized formats.

```ts
const document = fileReader({ types: ['application/pdf'], maxBytes: 2_000_000 });
const avatar = imageReader({ maxWidth: 512, maxHeight: 512, maxBytes: 500_000 });
```

Use `await document(request, 'document')` for the validated file or
`await avatar(request, 'avatar')` for a decoded and freshly encoded image.
Image dimensions are checked before encoding. The byte limit applies to both input and encoded output. Persist the returned `body` and `contentType`. Set the upload route's request
budget independently to allow the multipart framing.
