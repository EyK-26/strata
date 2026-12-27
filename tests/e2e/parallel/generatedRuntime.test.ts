import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { withProductionRedis } from '../../helpers/productionRedis';

// Keep cwd/env/module/SQL registries isolated from the security suite. The child
// verifier owns the generated install, CLI server, database and their cleanup.
for (const [name, flags] of [
	['OpenAPI preserves API-only scope and the runtime inventory', ['--openapi']],
	['HTTP boot, readiness, metrics and shutdown', ['--http']],
	[
		'PostgreSQL RLS production packaged CLI, OpenAPI and HTTP',
		['--production-rls', '--openapi', '--http'],
	],
] as const) {
	test(`generated-runtime: ${name}`, async () => {
		const repoRoot = join(import.meta.dir, '../../..');

		const verify = async (env: NodeJS.ProcessEnv) => {
			const child = Bun.spawn(
				[process.execPath, 'run', join(repoRoot, 'scripts/verify-generated-runtime.ts'), ...flags],
				{
					cwd: repoRoot,
					env,
					stdout: 'inherit',
					stderr: 'inherit',
					timeout: 170000,
					killSignal: 'SIGTERM',
				},
			);

			expect(await child.exited).toBe(0);
		};

		if (flags.some((flag) => flag === '--production-rls')) {
			await withProductionRedis(verify);
		} else {
			await verify(process.env);
		}
	}, 180000);
}
