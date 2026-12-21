import { expect, test } from 'bun:test';
import { join } from 'node:path';

async function runQualification(script: string): Promise<string> {
	const proc = Bun.spawn([process.execPath, join(import.meta.dir, '../../scripts', script)], {
		cwd: join(import.meta.dir, '../..'),
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 180000,
	});

	const [stdout, stderr, exit] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	expect({ stdout, stderr, exit }).toMatchObject({ exit: 0 });

	return stdout;
}

test('installed CLI models register explicitly and persist through selected repositories on PostgreSQL', async () => {
	const stdout = await runQualification('verify-model-generator.ts');

	expect(stdout).toContain('"installedModelGenerator":true');
	expect(stdout).toContain('"derivedRepositories":true');
	expect(stdout).toContain('"dialects":["postgres"]');
}, 185000);

test('installed RLS resources isolate workspaces through browser sessions and opaque tokens on PostgreSQL', async () => {
	const stdout = await runQualification('verify-rls-resource-generator.ts');

	expect(stdout).toContain('PASS installed RLS resource lifecycle react-cookie-rls');
	expect(stdout).toContain('PASS installed RLS resource lifecycle api-token-rls');
}, 185000);
