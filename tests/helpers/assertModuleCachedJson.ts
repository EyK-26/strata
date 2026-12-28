import assert from 'node:assert/strict';

/** Assertions against the listening generated app, using a discovered module's cached reads. */
async function assertModuleCachedJson(
	origin: string,
	apiPrefix: string,
	headers: Record<string, string>,
): Promise<void> {
	const read = (path: string, extra: Record<string, string> = {}) =>
		fetch(`${origin}${apiPrefix}/qualification-cache${path}`, {
			headers: { ...headers, ...extra },
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
		});

	for (const path of ['/plain', '/tagged']) {
		const first = await read(path);

		assert.equal(first.status, 200);
		assert.match(first.headers.get('content-type') ?? '', /application\/json/);
		assert.deepEqual(await first.json(), { loads: 1 });
		assert.equal(first.headers.get('cache-control'), 'private, must-revalidate');
		for (const vary of ['authorization', 'x-workspace-id']) {
			assert.ok(first.headers.get('vary')?.toLowerCase().includes(vary));
		}

		assert.ok(first.headers.get('x-request-id'));
		const etag = first.headers.get('etag');

		assert.ok(etag);
		const same = await read(path, { 'if-none-match': etag });

		assert.equal(same.status, 304);
		assert.equal(await same.text(), '');
		assert.equal(same.headers.get('etag'), etag);
	}

	const before = (await read('/tagged')).headers.get('etag') ?? '';

	assert.equal((await read('/invalidate')).status, 204);
	const changed = await read('/tagged', { 'if-none-match': before });

	assert.equal(changed.status, 200);
	assert.deepEqual(await changed.json(), { loads: 2 });
	assert.notEqual(changed.headers.get('etag'), before);
	assert.equal(await (await read('/false')).json(), false);
	const failed = await read('/failure');

	assert.equal(failed.status, 500);
	await failed.text();
	const recovered = await read('/failure');

	assert.equal(recovered.status, 200);
	assert.deepEqual(await recovered.json(), { attempts: 2 });
}

export { assertModuleCachedJson };
