#!/usr/bin/env bun
/** Verify publishable package versions and metadata. */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { PackageVersion } from './release-readiness';
import { parseStableVersion } from './stable-version';

const ROOT = join(import.meta.dir, '..');

/** Author of every published package and holder of the repository copyright. */
const AUTHOR = 'EyK-26';

/** The packages release in lockstep at the version of the first entry, the framework. */
const PACKAGE_DIRS: Record<string, string> = {
	'@getstrata/framework': 'packages/strata-framework/package.json',
	'create-strata': 'packages/create-strata/package.json',
};

/** Peers an application installs only for the feature that needs them. */
const OPTIONAL_RUNTIME_PEERS: Readonly<Record<string, readonly string[]>> = {
	'@getstrata/framework': ['@node-saml/node-saml', '@simplewebauthn/server', 'react', 'react-dom'],
};

/** Manifest sections whose entries are version requirements. */
const RANGE_SECTIONS = [
	'dependencies',
	'devDependencies',
	'peerDependencies',
	'optionalDependencies',
	'overrides',
] as const;

type Manifest = Partial<Record<(typeof RANGE_SECTIONS)[number], Record<string, string>>>;

/**
 * The packages are released together, and a generated application pins the framework to the exact
 * release (`bun run bump` retargets the pins).
 */
function isFrameworkPackage(name: string): boolean {
	return name.startsWith('@getstrata/') || name === 'create-strata';
}

/** Versions `bun.lock` resolves for top-level packages, by name. */
async function lockedVersions(root: string): Promise<Map<string, string>> {
	const lock = Bun.JSONC.parse(await readFile(join(root, 'bun.lock'), 'utf8')) as {
		packages?: Record<string, unknown>;
	};

	const versions = new Map<string, string>();

	for (const [name, entry] of Object.entries(lock.packages ?? {})) {
		const resolution = Array.isArray(entry) ? entry[0] : undefined;

		if (typeof resolution === 'string' && resolution.startsWith(`${name}@`)) {
			versions.set(name, resolution.slice(name.length + 1));
		}
	}

	return versions;
}

/**
 * Workspace tooling follows the tested minimum. Published runtime dependencies and
 * peers stay within the compatible version range starting at the tested release.
 */
function checkDependencyRanges(
	file: string,
	manifest: Manifest,
	locked: ReadonlyMap<string, string>,
	frameworkRange: (name: string) => string,
): string[] {
	const mismatches: string[] = [];

	for (const section of RANGE_SECTIONS) {
		for (const [name, range] of Object.entries(manifest[section] ?? {})) {
			if (isFrameworkPackage(name)) {
				const expected = frameworkRange(name);

				if (range !== expected) {
					mismatches.push(
						`${file}: ${section}.${name} must be ${expected}; framework packages move together.`,
					);
				}

				continue;
			}

			const published = file.startsWith('packages/') && section !== 'devDependencies';

			const prefix = published ? '^' : '>=';

			const minimum =
				typeof range === 'string' && range.startsWith(prefix) ? range.slice(prefix.length) : '';

			if (!parseStableVersion(minimum)) {
				const rule = published ? 'a caret range' : 'a ">=" minimum with no upper bound';

				mismatches.push(`${file}: ${section}.${name} must be ${rule}, got "${range}".`);

				continue;
			}

			const tested = locked.get(name);

			if (tested === undefined) {
				mismatches.push(`${file}: ${section}.${name} is not resolved in bun.lock.`);
			} else if (minimum !== tested) {
				mismatches.push(
					`${file}: ${section}.${name} must start at ${tested}, the version bun.lock resolves, got "${range}".`,
				);
			}
		}
	}

	return mismatches;
}

async function releaseVersion(root: string): Promise<string> {
	const framework = JSON.parse(
		await readFile(join(root, PACKAGE_DIRS['@getstrata/framework'] ?? ''), 'utf8'),
	) as { version: string };

	return framework.version;
}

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

	const workspace = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as Manifest & {
		engines?: { bun?: string };
	};

	const locked = await lockedVersions(root);

	mismatches.push(...checkDependencyRanges('package.json', workspace, locked, () => 'workspace:*'));

	if (workspace.engines?.bun !== bunRange) {
		mismatches.push(`package.json: engines.bun must be ${bunRange} to match .bun-version.`);
	}

	const release = await releaseVersion(root);

	for (const [name, relativePath] of Object.entries(PACKAGE_DIRS)) {
		const packageJson = JSON.parse(await readFile(join(root, relativePath), 'utf8')) as Manifest & {
			name: string;
			version: string;
			license?: string;
			author?: unknown;
			engines?: { bun?: string };
			peerDependenciesMeta?: Record<string, { optional?: boolean }>;
			repository?: { type: string; url: string; directory: string };
			files?: string[];
		};

		packages.push(packageJson);
		mismatches.push(...checkDependencyRanges(relativePath, packageJson, locked, () => release));

		for (const optionalPeer of OPTIONAL_RUNTIME_PEERS[name] ?? []) {
			if (
				!packageJson.peerDependencies?.[optionalPeer] ||
				packageJson.peerDependenciesMeta?.[optionalPeer]?.optional !== true ||
				Object.hasOwn(packageJson.dependencies ?? {}, optionalPeer) ||
				Object.hasOwn(packageJson.optionalDependencies ?? {}, optionalPeer)
			) {
				mismatches.push(`${name}: ${optionalPeer} must be declared only as an optional peer.`);
			}
		}

		if (packageJson.version !== release) {
			mismatches.push(
				`${name}: expected ${release} to match @getstrata/framework (the packages release in lockstep), got ${packageJson.version}`,
			);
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

		const requiredFiles = ['LICENSE', 'README.md', 'dist'];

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

	return mismatches;
}

if (import.meta.main) {
	const mismatches = await verifyPackageMetadata();

	if (mismatches.length > 0) {
		console.error(`Package verification failed:\n${mismatches.join('\n')}`);
		process.exit(1);
	}

	console.log(
		`Package versions and metadata OK: ${Object.keys(PACKAGE_DIRS).join(', ')} at ${await releaseVersion(ROOT)}.`,
	);
}

export { AUTHOR, checkDependencyRanges, PACKAGE_DIRS, verifyPackageMetadata };
