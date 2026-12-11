import { createStorageDriver } from '/home/user/strata/src/core/storage/storage.ts';
const requests: string[] = [];
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) { requests.push(`${req.method} ${new URL(req.url).pathname}`); return new Response('secret-bytes', { status: 200, headers: { etag: '"x"' } }); } });
const s3 = createStorageDriver({ driver: 's3', s3: { accessKeyId: 'a', secretAccessKey: 'b', bucket: 'tenant-uploads', endpoint: `http://127.0.0.1:${server.port}`, region: 'us-east-1' } });
const got = await s3.get('avatars/../../billing-exports/2026/all-customers.csv');
await s3.delete('../billing-exports/2026/all-customers.csv');
console.log(requests.join('\n'), '\nget returned:', got && new TextDecoder().decode(got));
server.stop(true);
