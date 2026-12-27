import { test } from 'bun:test';

import { visit } from '../visit';

const app = visit('stopping');

test('the application is stopped', async () => {
	await app.app.application.stop();
});
