import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { generateProject, resolveTemplateRoot } from '../packages/strata-starter/src/generate.ts';
import { exampleAppLayers } from '../packages/strata-starter/src/presets.ts';

import { useStrataPackages } from './candidate-packages';

// Build input for the framework's acceptance image, never a deployable product demo.
const app = resolve(process.argv[2] ?? '/opt/strata-acceptance');

const packs = `${app}-packages`;

await mkdir(packs, { recursive: true });
generateProject({
	projectName: 'docker-acceptance',
	targetDir: app,
	layers: exampleAppLayers('strata-enterprise'),
	templateRoot: resolveTemplateRoot(),
});
const manifestPath = join(app, 'package.json');

const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

await useStrataPackages(manifest, (part) => {
	const pack = Bun.spawnSync(
		['bun', 'pm', 'pack', '--quiet', '--ignore-scripts', '--destination', packs],
		{
			cwd: join(import.meta.dir, `../packages/strata-${part}`),
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30000,
		},
	);

	if (pack.exitCode !== 0) {
		throw new Error(`Candidate ${part} pack failed: ${new TextDecoder().decode(pack.stderr)}`);
	}

	const filename = new TextDecoder().decode(pack.stdout).trim().split('\n').at(-1);

	if (!filename) {
		throw new Error(`Missing ${part} tarball`);
	}

	return resolve(packs, filename);
});

await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
const install = Bun.spawnSync(['bun', 'install', '--production', '--ignore-scripts'], {
	cwd: app,
	stdout: 'inherit',
	stderr: 'inherit',
	timeout: 60000,
});

if (install.exitCode !== 0) {
	throw new Error('Candidate app install failed');
}
