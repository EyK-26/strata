// Proof: default upload policy (5 MiB) is unreachable under the default global body limit (1 MiB).
import { test } from 'bun:test';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { parseMultipartUpload } from '/home/user/strata/src/core/http/parseMultipartUpload';
import { DEFAULT_UPLOAD_POLICY } from '/home/user/strata/src/core/http/uploads';

test('upload limits', async () => {
  const routes = { '/upload': { POST: async (request: Request) => {
    const file = await parseMultipartUpload(request, 'file', DEFAULT_UPLOAD_POLICY);
    return Response.json({ size: file.size });
  } } };
  const env = { ...process.env, MAX_REQUEST_BODY_BYTES: undefined };
  const server = createWebServer({ port: 0, env, native: { hostname: '127.0.0.1' }, routes });
  try {
    for (const mib of [0.5, 2, 4]) {
      const form = new FormData();
      form.append('file', new File(['a'.repeat(mib * 1024 * 1024)], 'notes.txt', { type: 'text/plain' }));
      const r = await fetch(new URL('/upload', server.url), { method: 'POST', body: form });
      console.log(`upload ${mib} MiB (policy max ${DEFAULT_UPLOAD_POLICY.maxBytes / 1048576} MiB): ${r.status} ${(await r.text()).slice(0, 60)}`);
    }
  } finally {
    await server.stop(true);
  }
});
