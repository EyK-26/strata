#!/usr/bin/env bun
/** Verify publishable package versions and metadata. */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { checkPackagePeerCompatibility, type PackageVersion } from './release-readiness';

const ROOT = join(import.meta.dir, '..');

const EXPECTED: Record<string, string> = {
	'@getstrata/core': '7.0.0',
	'@getstrata/bootstrap': '7.0.0',
	'@getstrata/cli': '7.0.0',
	'@getstrata/starter': '7.0.0',
	'create-strata': '7.0.0',
};

const PACKAGE_DIRS: Record<string, string> = {
	'@getstrata/core': 'packages/strata-core/package.json',
	'@getstrata/bootstrap': 'packages/strata-bootstrap/package.json',
	'@getstrata/cli': 'packages/strata-cli/package.json',
	'@getstrata/starter': 'packages/strata-starter/package.json',
	'create-strata': 'packages/create-strata/package.json',
};

const mismatches: string[] = [];

const packages: PackageVersion[] = [];

const license = await readFile(join(ROOT, 'LICENSE'), 'utf8');

for (const [name, relativePath] of Object.entries(PACKAGE_DIRS)) {
	const packageJson = JSON.parse(await readFile(join(ROOT, relativePath), 'utf8')) as {
		name: string;
		version: string;
		license?: string;
		repository?: { type: string; url: string; directory: string };
		files?: string[];
		dependencies?: Record<string, string>;
		peerDependencies?: Record<string, string>;
	};

	packages.push(packageJson);
	const expected = EXPECTED[name];

	if (packageJson.version !== expected) {
		mismatches.push(`${name}: expected ${expected}, got ${packageJson.version}`);
	}

	const directory = dirname(relativePath);

	const repository = packageJson.repository;

	if (packageJson.license !== 'MIT') {
		mismatches.push(`${name}: expected MIT license metadata.`);
	}

	if (
		(await Bun.file(join(ROOT, directory, 'LICENSE'))
			.text()
			.catch(() => undefined)) !== license
	) {
		mismatches.push(`${name}: LICENSE must match the repository license.`);
	}

	if (
		repository?.type !== 'git' ||
		repository.url !== 'git+https://github.com/EyK-26/strata.git' ||
		repository.directory !== directory
	) {
		mismatches.push(`${name}: repository metadata must identify ${directory} over git+https.`);
	}

	const requiredFiles = [
		'LICENSE',
		'README.md',
		...(name === '@getstrata/cli' ? ['cli.ts', 'src'] : ['dist']),
	];

	if (existsSync(join(ROOT, directory, 'CHANGELOG.md'))) {
		requiredFiles.push('CHANGELOG.md');
	}

	for (const file of requiredFiles) {
		if (!packageJson.files?.includes(file)) {
			mismatches.push(`${name}: files must include ${file}.`);
		}
	}

	if (packageJson.dependencies?.typescript || packageJson.peerDependencies?.typescript) {
		mismatches.push(`${name}: TypeScript belongs in development dependencies.`);
	}
}

mismatches.push(...checkPackagePeerCompatibility(packages));

if (mismatches.length > 0) {
	console.error(`Package verification failed:\n${mismatches.join('\n')}`);
	process.exit(1);
}

console.log(
	'Package versions and metadata OK:',
	Object.entries(EXPECTED)
		.map(([k, v]) => `${k}@${v}`)
		.join(', '),
);
