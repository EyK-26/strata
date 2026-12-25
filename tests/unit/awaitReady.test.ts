import { expect, test } from 'bun:test';

import { awaitReady } from '../helpers/awaitReady';

test('a readiness that is refused at first is asked again, until the time is up', async () => {
	const answers = [503, 503, 200];

	const send = async () => new Response(null, { status: answers.shift() ?? 503 });

	expect((await awaitReady('http://app.test', send)).status).toBe(200);
	expect(answers).toEqual([]);
	expect((await awaitReady('http://app.test', send, 0)).status).toBe(503);
});
