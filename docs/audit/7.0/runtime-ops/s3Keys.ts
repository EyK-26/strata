// Proof: the S3 driver passes keys through unchecked (only leading slashes are stripped),
// while the local driver rejects the same keys. Observe the object path the S3 client
// actually requests from a fake endpoint.
import { createStorageDriver, LocalStorageDriver } from '/home/user/strata/src/core/storage/storage.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const requests: string[] = [];
const server = Bun.serve({
	port: 0, hostname: '127.0.0.1',
	fetch(req) { requests.push(`${req.method} ${new URL(req.url).pathname}`); return new Response('', { status: 200, headers: { etag: '"x"' } }); },
});
const s3 = createStorageDriver({ driver: 's3', s3: { accessKeyId: 'a', secretAccessKey: 'b', bucket: 'bucket', endpoint: `http://127.0.0.1:${server.port}`, region: 'us-east-1' } });
const local = new LocalStorageDriver(mkdtempSync(`${process.env.TMPDIR ?? tmpdir()}/strata-audit-`));
for (const key of ['tenants/2/../1/invoice.pdf', '/avatars/7.png', '../outside.txt']) {
	requests.length = 0;
	const s3Result = await s3.put(key, 'data').then(() => `ok -> ${requests.join(', ')}`, (e) => `rejected: ${e.message}`);
	const localResult = await local.put(key, 'data').then(() => 'ok', (e) => `rejected: ${e.message}`);
	console.log(`key=${JSON.stringify(key)}\n  s3:    ${s3Result}\n  local: ${localResult}`);
}
server.stop(true);
