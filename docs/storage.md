# Files and images

`services.storage` has `put`, `get`, `delete` and `exists`. A missing file reads as `null`.

## Uploads

```ts
// src/http/controllers/DocumentController.ts
import type { ModuleServices } from '@getstrata/framework/application';
import type { Context } from '@getstrata/framework/routes';
import { fileReader } from '@getstrata/framework/validation';

const readDocument = fileReader({ types: ['application/pdf'], maxBytes: 4_000_000 });

export class DocumentController {
	private readonly storage;

	constructor(services: ModuleServices) {
		this.storage = services.storage;
	}

	async store({ request }: Context) {
		const upload = await readDocument(request, 'document');
		const key = `documents/${crypto.randomUUID()}.pdf`;
		await this.storage.put(key, upload.contents, { signal: request.signal });
		return { key, name: upload.fileName, type: upload.mimeType };
	}
}
```

```ts
// src/routes/api.ts
import { defineRoutes, post } from '@getstrata/framework/routes';

import { DocumentController } from '../http/controllers/DocumentController.ts';

export default defineRoutes({
	documents: post('/documents', [DocumentController, 'store'], {
		auth: 'required',
		request: { maxBodyBytes: 5_000_000 },
	}),
});
```

The default body limit is 1 MiB, so set `maxBodyBytes` above the file limit. A server needs about
three times `maxBodyBytes` of memory for each upload it receives at the same time: 20 uploads of
5 MB take 300 MB. JSON and forms arrive before the handler takes a database connection; a handler
that streams another content type on such a route holds its connection until the body has arrived.

Choose the storage key yourself; never use the client's file name as a path. Keep the key and type
in your own table, and check the user's rights before you serve the file.

## Validate with a request class

```ts
import { rule, WebFormRequest } from '@getstrata/framework/validation';

export class UpdateCover extends WebFormRequest.rules({
	cover: [rule.file({ types: ['image/png', 'image/jpeg'], maxBytes: 500_000 })],
}) {}
```

The handler receives a `File`. `fileReader` and `imageReader` also work outside forms.

| Helper                                           | Result                                              |
| ------------------------------------------------ | --------------------------------------------------- |
| `fileReader({ types, maxBytes })`                | `contents`, `fileName`, `mimeType`.                 |
| `imageReader({ maxWidth, maxHeight, maxBytes })` | A decoded, re-encoded image: `body`, `contentType`. |

The content must match the declared type: JPEG, PNG, GIF, WebP, PDF and ZIP are checked by their
bytes, text types must be UTF-8. Other binary types are refused, and production refuses to start
with `UPLOAD_ALLOW_UNKNOWN_MIME=true`. These checks do not scan for malware or validate a whole
document.

## Resize images

```ts
import { transformImageContents } from '@getstrata/framework/storage';

export async function thumbnail(contents: Uint8Array) {
	return transformImageContents(contents, {
		width: 400,
		height: 300,
		fit: 'inside',
		format: 'webp',
		quality: 80,
	});
}
```

The result has `body`, `contentType`, `width` and `height`. `fit: 'fill'` stretches. Images are not
enlarged unless `withoutEnlargement: false`. Output is JPEG, PNG or WebP; a GIF keeps its first
frame. Input and output are at most 8 MiB, decoded input 16 million pixels, output 4096 per side.

## Drivers

| Setting                                                    | Meaning                                       |
| ---------------------------------------------------------- | --------------------------------------------- |
| `STORAGE_DRIVER`                                           | `local` (default) or `s3`.                    |
| `STORAGE_PATH`                                             | Local folder, `storage`.                      |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_BUCKET` | Required for `s3`.                            |
| `AWS_REGION`, `AWS_ENDPOINT`, `AWS_SESSION_TOKEN`          | Region (`us-east-1`), S3-compatible endpoint. |

Local files survive a new container only on a mounted volume, and every replica needs the same
one. Production warns about local storage. Bun sends an `AWS_SESSION_TOKEN` or `S3_SESSION_TOKEN`
found in the process environment with every S3 request, so do not set one with other keys.

Your own driver goes in `storage: (environment) => driver` in `defineApplication`. It needs
`put`, `get`, `delete`, `exists`, `readStream` and `writeStream`.

## Streams and temporary links

```ts
import type { ModuleServices } from '@getstrata/framework/application';
import { NotFoundError } from '@getstrata/framework/errors';
import { requireStreamingStorage } from '@getstrata/framework/storage';

export async function download(
	{ storage }: ModuleServices,
	document: { key: string; ownerId: number },
	userId: number,
) {
	// Check access to the record before you read the file.
	if (document.ownerId !== userId) throw new NotFoundError();
	const stream = await requireStreamingStorage(storage).readStream(document.key);
	if (!stream) throw new NotFoundError();
	return new Response(stream, {
		headers: {
			// Your values, never the uploader's.
			'Content-Type': 'application/pdf',
			'Content-Disposition': 'attachment; filename="document.pdf"',
			'X-Content-Type-Options': 'nosniff',
		},
	});
}
```

With S3, `temporaryUrlStorage(storage)?.temporaryUrl(key, { expiresIn: 300 })` gives a link instead (1 second to 7 days, 900 by default). Check access first. S3 sends the file with its own headers. Only S3 signs links.

A failed write to local storage can leave a partial file. `writeStream` takes a stream or a `Blob`.

## When something fails

| Message                              | What to do                                                    |
| ------------------------------------ | ------------------------------------------------------------- |
| `413`                                | Raise the reader's `maxBytes` and the route's `maxBodyBytes`. |
| `This file type is not accepted.`    | Add the type, or send the right content.                      |
| `Image dimensions exceed the limit.` | Raise `maxWidth` and `maxHeight` (4096 at most).              |
| S3 requests are refused              | Check the keys, region and endpoint.                          |
