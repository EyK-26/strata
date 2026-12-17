#!/usr/bin/env bun
/** Verify publishable package versions and metadata. */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { checkPackagePeerCompatibility, type PackageVersion } from './release-readiness';

const ROOT = join(import.meta.dir, '..');

/** Author of every published package and holder of the repository copyright. */
const AUTHOR = 'EyK-26';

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

/** Every mismatch between the publishable packages and the repository's metadata rules. */
async function verifyPackageMetadata(root: string = ROOT): Promise<string[]> {
	const mismatches: string[] = [];

	const packages: PackageVersion[] = [];

	const license = await readFile(join(root, 'LICENSE'), 'utf8');

	if (!new RegExp(`^Copyright \\(c\\) \\d{4} ${AUTHOR}$`, 'm').test(license)) {
		mismatches.push(`LICENSE: the copyright line must name ${AUTHOR}.`);
	}

	const bunVersion = (await readFile(join(root, '.bun-version'), 'utf8')).trim();

	const bunRange = `>=${bunVersion}`;

	const workspace = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
		engines?: { bun?: string };
	};

	if (workspace.engines?.bun !== bunRange) {
		mismatches.push(`package.json: engines.bun must be ${bunRange} to match .bun-version.`);
	}

	for (const [name, relativePath] of Object.entries(PACKAGE_DIRS)) {
		const packageJson = JSON.parse(await readFile(join(root, relativePath), 'utf8')) as {
			name: string;
			version: string;
			license?: string;
			author?: unknown;
			engines?: { bun?: string };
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

		if (packageJson.author !== AUTHOR) {
			mismatches.push(`${name}: author must be ${JSON.stringify(AUTHOR)}.`);
		}

		if (
			(await Bun.file(join(root, directory, 'LICENSE'))
				.text()
				.catch(() => undefined)) !== license
		) {
			mismatches.push(`${name}: LICENSE must match the repository license.`);
		}

		if (packageJson.engines?.bun !== bunRange) {
			mismatches.push(`${name}: engines.bun must be ${bunRange} to match .bun-version.`);
		}

		const readme = await Bun.file(join(root, directory, 'README.md'))
			.text()
			.catch(() => '');

		const required = [...readme.matchAll(/Requires Bun (\S*?\d)(?![\w.-]*\d)/g)].map(
			(match) => match[1],
		);

		if (required.length === 0 || required.some((range) => range !== bunRange)) {
			mismatches.push(`${name}: README must state "Requires Bun ${bunRange}".`);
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

		if (existsSync(join(root, directory, 'CHANGELOG.md'))) {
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

	// Entry shims are TypeScript sources; declarations come from the build, never from Git.
	const tracked = Bun.spawnSync(['git', 'ls-files', '-z', '--', 'packages/*/entries/**.d.ts'], {
		cwd: root,
		stdout: 'pipe',
		stderr: 'pipe',
	});

	if (tracked.exitCode !== 0) {
		mismatches.push(`git ls-files failed: ${tracked.stderr.toString().trim()}`);
	}

	for (const file of tracked.stdout.toString().split('\0').filter(Boolean)) {
		mismatches.push(`${file}: declaration files must not be tracked under packages/*/entries.`);
	}

	mismatches.push(...checkPackagePeerCompatibility(packages));

	return mismatches;
}

if (import.meta.main) {
	const mismatches = await verifyPackageMetadata();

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
}

export { AUTHOR, PACKAGE_DIRS, verifyPackageMetadata };
