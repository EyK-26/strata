import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('literal generated onboarding waits for postgres/Redis/SMTP and rejects unhealthy dependencies', async () => {
	const child = Bun.spawn([process.execPath, 'scripts/verify-starter-readiness.ts'], {
		cwd: join(import.meta.dir, '../..'),
		env: process.env,
		stdout: 'inherit',
		stderr: 'inherit',
		timeout: 290_000,
		killSignal: 'SIGTERM',
	});

	expect(await child.exited).toBe(0);
	// A machine without the images of the four services pulls them first.
}, 300_000);
