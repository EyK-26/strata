import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('a generated app builds its Dockerfile, migrates and serves through the Compose prod profile', async () => {
	const child = Bun.spawn([process.execPath, 'scripts/verify-generated-app-docker.ts'], {
		cwd: join(import.meta.dir, '../../..'),
		env: process.env,
		stdout: 'inherit',
		stderr: 'inherit',
		timeout: 890000,
		killSignal: 'SIGTERM',
	});

	expect(await child.exited).toBe(0);
}, 900000);
