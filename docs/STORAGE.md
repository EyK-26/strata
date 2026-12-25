# Storage

For controller upload workflows, bounded multipart streams and native Bun image
transforms, see [Uploads and images](MEDIA.md).

Application dependencies and `CORE_STORAGE_TOKEN` expose the structural `Storage`
consumer interface (`put`, `get`, `delete`, `exists`). The application binds both to the same
storage in every boot mode. Custom adapters need no manager internals. Missing reads return
`null`; deletion is idempotent; other failures reject.

An application replaces the configured driver with a factory, which runs once per boot with
that boot's environment, before migrations or any connection:

```ts
export default defineApplication({
	name: 'shop',
	storage: (environment) => createApplicationStorageDriver(environment),
});
```

The production warning about local storage still reads `STORAGE_DRIVER`; set it to the
backend the factory uses.

## Drivers

Every `StorageDriver` implements `put`, `get`, `delete`, `exists`, `readStream` and
`writeStream`. `StorageManager`, the `storage` factory of `defineApplication` and the custom bindings
(`createStorageBindings({ driver: 'custom', storage })`) reject a
driver that lacks one of them when it is supplied, with
`Storage requires put, get, delete, exists, readStream, and writeStream capabilities.`
`assertStorageDriver` applies the same check. The native local and S3 drivers pass one
contract suite (`tests/integration/storageDriverContract.integration.test.ts`); a new driver
joins its list.

## Configuration

| Environment variable                                       | Purpose                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`                                           | `local` by default, or `s3` for S3-compatible object storage.                                                 |
| `STORAGE_PATH`                                             | Local directory, default `storage`. Generated applications resolve relative paths from the project directory. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_BUCKET` | Required with `STORAGE_DRIVER=s3`.                                                                            |
| `AWS_REGION`                                               | S3 region, defaults to `us-east-1`.                                                                           |
| `AWS_ENDPOINT`                                             | Optional endpoint for S3-compatible providers. The default uses the configured region’s AWS S3 endpoint.      |
| `AWS_SESSION_TOKEN`                                        | Optional session token for temporary credentials.                                                             |

Boot reads and snapshots configuration from the supplied environment. The S3 adapter requires explicit credentials in that environment.

Bun's S3 client also reads a session token from the process environment, `.env` files
included, when the process starts, and sends it with every request and presigned URL whenever
the configuration has none. Neither the supplied environment nor a later change to
`process.env` stops this. Do not start a process that uses static keys for another account or
an S3-compatible provider with `AWS_SESSION_TOKEN` or `S3_SESSION_TOKEN` set.

Production startup warns when local storage is selected or falls back to the default. Local files survive container replacement only on a persistent mount. Replicas need a shared mount to see the same files. In the generated image, `/app/storage` is writable by the non-root runtime user, and a mounted directory must grant that user write access.

## Streaming

Every driver, and so `StorageManager`, implements `StreamingStorage`. The consumer port
does not, so narrow it when a transfer needs streams:

```ts
import { requireStreamingStorage } from '@getstrata/core/storage/storage';

const storage = requireStreamingStorage(context.dependencies.storage);
await storage.writeStream('reports/export.csv', exportStream);
const download = await storage.readStream('reports/export.csv');
// Consume download, or cancel it if it is no longer needed.
```

`writeStream` accepts a single-use `ReadableStream<Uint8Array>` or a `Blob`, including
a Bun file. Local writes use `Bun.write`; S3 stream writes await the native multipart
writer for each chunk. `readStream` returns a byte stream, or `null` for a missing
object. It primes one chunk to classify native missing errors without buffering the
whole object. Further errors reject the reader; cancelling the returned stream
cancels the native source. Upload sink failures cancel the input stream.

`requireStreamingStorage` throws only for a handwritten consumer adapter without both
stream methods. Streams carry no HTTP response behavior or headers. Failed writes may leave partial local
files; overwrite atomicity and concurrent-reader isolation are not promised. Native
S3 multipart buffering and limits follow the installed Bun runtime. The focused
contract tests do not qualify production S3 providers or establish throughput or
memory benchmarks.

## Temporary URLs

Presigned read URLs are a separate capability, `TemporaryUrlStorage`. Only the S3 driver
has it; local storage cannot sign a URL and has no `temporaryUrl` member.
`temporaryUrlStorage(storage)` returns the capability, or `null` when the driver behind
the storage cannot sign, so callers choose a fallback instead of catching an error:

```ts
import { temporaryUrlStorage } from '@getstrata/core/storage/storage';

const signer = temporaryUrlStorage(context.dependencies.storage);
const href =
	signer === null
		? `/downloads/${encodeURIComponent(key)}` // An application route that streams the file.
		: await signer.temporaryUrl(key, { expiresIn: 300 });
```

`StorageManager#temporaryUrls()` returns the same capability, captured when the manager
is built. It normalizes the key and checks the signal before the driver signs. The
lifetime is an integer number of seconds from 1 to 604800 (seven days) and defaults to
900; other values reject with a `TypeError`. Signing makes no request to the bucket.
