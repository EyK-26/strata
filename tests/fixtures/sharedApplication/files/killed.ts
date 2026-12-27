import { test } from 'bun:test';

import { visit } from '../visit';

visit('killed');

test('the process ends at once', () => {
	process.kill(process.pid, 'SIGKILL');
});
