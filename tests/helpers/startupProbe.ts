/** Shared installation of the normal module used by opt-in and mandatory startup probes. */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeComposition } from '../../scripts/generated-app.ts';

export const STARTUP_PROBE_OPTIONS = [
	'--frontend=api',
	'--tenancy=none',
	'--cache=array',
	'--queue=sync',
	'--mail=log',
	'--no-scim',
	'--no-metrics',
	'--no-docker',
];

export async function installStartupProbe(app: string) {
	const target = join(app, 'src/qualification');

	await mkdir(target, { recursive: true });
	const source = join(import.meta.dir, '../../scripts/fixtures/m1-startup');

	for (const name of ['consumer.ts', 'module.ts', 'state.ts', 'types.ts']) {
		await copyFile(join(source, name), join(target, name));
	}

	const directory = join(app, 'src/modules/owned-startup-probe');

	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, 'index.ts'),
		'export { default } from "../../qualification/module.ts";\n',
		{ flag: 'wx' },
	);
	writeComposition(app);

	// Observe the original entrypoint owner through its existing public option. This is
	// test-only instrumentation; the real generated server and lifecycle still execute.
	const entrypoint = join(app, 'src/serve.ts');

	const original = await readFile(entrypoint, 'utf8');

	const boot = 'createAppServer()';

	if (!original.includes(`await serveApplication(() => ${boot}, { exitOnFailure: true });`)) {
		throw new Error('Startup probe expected the canonical generated server entrypoint');
	}

	await writeFile(
		entrypoint,
		'import { captureOwner } from "./qualification/state.ts";\n' +
			original.replace(boot, 'createAppServer({ onConstructed: captureOwner })'),
	);

	return target;
}
