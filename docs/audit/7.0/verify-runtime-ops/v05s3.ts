// OPS-05: which path does Bun's S3 client sign, and which does it send? A local fake S3
// endpoint recomputes SigV4 over (a) the received path and (b) the un-normalised path.
import { createHash, createHmac } from 'node:crypto';
import { createStorageDriver, LocalStorageDriver } from '/home/user/strata/src/core/storage/storage.ts';
import { mkdtempSync } from 'node:fs';
const SECRET = 'b';
const hmac = (k: Buffer | string, d: string) => createHmac('sha256', k).update(d).digest();
const sha = (d: string) => createHash('sha256').update(d).digest('hex');
function signatureFor(req: Request, path: string, query: string) {
	const auth = req.headers.get('authorization') ?? '';
	const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]+)/.exec(auth);
	if (!m) return { given: 'none', ok: false };
	const [, , date, region, signed, given] = m;
	const headers = signed.split(';').map((h) => `${h}:${(req.headers.get(h) ?? '').trim()}\n`).join('');
	const canonical = [req.method, path, query, headers, signed, req.headers.get('x-amz-content-sha256') ?? 'UNSIGNED-PAYLOAD'].join('\n');
	const toSign = ['AWS4-HMAC-SHA256', req.headers.get('x-amz-date'), `${date}/${region}/s3/aws4_request`, sha(canonical)].join('\n');
	const key = hmac(hmac(hmac(hmac(`AWS4${SECRET}`, date), region), 's3'), 'aws4_request');
	return { ok: createHmac('sha256', key).update(toSign).digest('hex') === given };
}
let current = { original: '' };
const log: string[] = [];
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
	const url = new URL(req.url);
	const recv = signatureFor(req, url.pathname, url.search.slice(1));
	const orig = signatureFor(req, current.original, url.search.slice(1));
	log.push(`${req.method} sent=${url.pathname} sigValidForSentPath=${recv.ok} sigValidForUnnormalisedPath=${orig.ok}`);
	return new Response('secret-bytes', { status: 200, headers: { etag: '"x"' } });
} });
const s3 = createStorageDriver({ driver: 's3', s3: { accessKeyId: 'a', secretAccessKey: SECRET, bucket: 'bucket', endpoint: `http://127.0.0.1:${server.port}`, region: 'us-east-1' } });
const local = new LocalStorageDriver(mkdtempSync('/tmp/claude-0/s/584444167283/scratchpad/audit/verify-runtime-ops/local-'));
for (const key of ['tenants/1/ok.pdf', 'tenants/2/../1/invoice.pdf', '/avatars/7.png', '../other-bucket/x.csv', 'a/./b.txt']) {
	log.length = 0;
	current = { original: `/bucket/${key.replace(/^\/+/, '')}` };
	const s3r = await s3.put(key, 'data').then(() => 'ok', (e) => `rejected: ${e.message}`);
	const lr = await local.put(key, 'data').then(() => 'ok', (e) => `rejected: ${e.message}`);
	console.log(`key=${JSON.stringify(key)} s3=${s3r} [${log.join(' | ')}] local=${lr}`);
}
log.length = 0; current = { original: '/bucket/avatars/../../billing/all.csv' };
const got = await s3.get('avatars/../../billing/all.csv');
console.log(`get('avatars/../../billing/all.csv') -> ${log.join(' | ')} returned=${got && new TextDecoder().decode(got)}`);
server.stop(true);
