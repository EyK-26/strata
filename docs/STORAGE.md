# Storage

For controller upload workflows, bounded multipart streams and native Bun image
transforms, see [Uploads and images](MEDIA.md).

Application dependencies and `CORE_STORAGE_TOKEN` expose the structural `Storage`
consumer interface (`put`, `get`, `delete`). Custom adapters need no manager internals.
Missing reads return `null`; deletion is idempotent; other failures reject.

## Configuration

| Environment variable                                       | Purpose                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`                                           | `local` by default, or `s3` for S3-compatible object storage.                                                 |
| `STORAGE_PATH`                                             | Local directory, default `storage`. Generated applications resolve relative paths from the project directory. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_BUCKET` | Required with `STORAGE_DRIVER=s3`.                                                                            |
| `AWS_REGION` or `S3_REGION`                                | S3 region, defaults to `us-east-1`.                                                                           |
| `AWS_ENDPOINT` or `S3_ENDPOINT`                            | Optional endpoint for S3-compatible providers. The default uses the configured region’s AWS S3 endpoint.      |
| `AWS_SESSION_TOKEN` or `S3_SESSION_TOKEN`                  | Optional session token for temporary credentials.                                                             |

When both forms are set, `AWS_` takes precedence for region, endpoint and session token. Boot reads and snapshots configuration from the supplied environment. The S3 adapter requires explicit credentials in that environment.

Production startup warns when local storage is selected or falls back to the default. Local files survive container replacement only on a persistent mount. Replicas need a shared mount to see the same files. In the generated image, `/app/storage` is writable by the non-root runtime user, and a mounted directory must grant that user write access.

## Streaming

Native local and Bun S3 drivers also implement `StreamingStorage`. Narrow the consumer
when a transfer needs streams:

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

A legacy buffered adapter still works with `StorageManager`. Requesting its streaming
capability throws when its driver does not implement both stream methods. Streams
carry no HTTP response behavior or headers. Failed writes may leave partial local
files; overwrite atomicity and concurrent-reader isolation are not promised. Native
S3 multipart buffering and limits follow the installed Bun runtime. The focused
contract tests do not qualify production S3 providers or establish throughput or
memory benchmarks.
