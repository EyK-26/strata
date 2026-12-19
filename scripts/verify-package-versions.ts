#!/usr/bin/env bun
/** Verify publishable package versions and metadata. */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { gitEnvironment } from './git-environment';
import { checkPackagePeerCompatibility, type PackageVersion } from './release-readiness';
import { parseStableVersion } from './stable-version';

const ROOT = join(import.meta.dir, '..');

/** Author of every published package and holder of the repository copyright. */
const AUTHOR = 'EyK-26';

/** The framework packages release in lockstep at the version of the first entry, core. */
const PACKAGE_DIRS: Record<string, string> = {
	'@getstrata/core': 'packages/strata-core/package.json',
	'@getstrata/bootstrap': 'packages/strata-bootstrap/package.json',
	'@getstrata/cli': 'packages/strata-cli/package.json',
	'@getstrata/starter': 'packages/strata-starter/package.json',
	'create-strata': 'packages/create-strata/package.json',
};

const OPTIONAL_RUNTIME_PEERS: Readonly<Record<string, string>> = {
	'@getstrata/core': '@node-saml/node-saml',
	'@getstrata/bootstrap': '@simplewebauthn/server',
};

/** Packages whose build reads src directly; their directories carry no source of their own. */
const SOURCE_BUILT_PACKAGES = ['packages/strata-core', 'packages/strata-bootstrap'];

const SOURCE_BUILT_PACKAGE_FILES: ReadonlySet<string> = new Set([
	'package.json',
	'README.md',
	'LICENSE',
	'CHANGELOG.md',
	'tsconfig.types.json',
]);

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
 * The framework packages are released together, and an install holds one copy of each class
 * they compare with `instanceof`. Their ranges stay on one major (`bun run bump` retargets
 * them): a minimum would let a later core major meet an older bootstrap or CLI.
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
						`${file}: ${section}.${name} must be ${expected}; framework packages move together on one major.`,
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
	const core = JSON.parse(
		await readFile(join(root, PACKAGE_DIRS['@getstrata/core'] ?? ''), 'utf8'),
	) as { version: string };

	return core.version;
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
		mismatches.push(
			...checkDependencyRanges(relativePath, packageJson, locked, () => `^${release}`),
		);

		const optionalPeer = OPTIONAL_RUNTIME_PEERS[name];

		if (
			optionalPeer &&
			(!packageJson.peerDependencies?.[optionalPeer] ||
				packageJson.peerDependenciesMeta?.[optionalPeer]?.optional !== true ||
				Object.hasOwn(packageJson.dependencies ?? {}, optionalPeer) ||
				Object.hasOwn(packageJson.optionalDependencies ?? {}, optionalPeer))
		) {
			mismatches.push(`${name}: ${optionalPeer} must be declared only as an optional peer.`);
		}

		if (packageJson.version !== release) {
			mismatches.push(
				`${name}: expected ${release} to match @getstrata/core (the packages release in lockstep), got ${packageJson.version}`,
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

	// The core and bootstrap builds read src directly, so their package directories hold only the
	// manifest, its documents and the declaration build config. Any other tracked file is a stale
	// shim or a committed build output that nothing reads.
	const tracked = Bun.spawnSync(
		['git', 'ls-files', '-z', '--', ...SOURCE_BUILT_PACKAGES.map((directory) => `${directory}/`)],
		{ cwd: root, env: gitEnvironment(process.env), stdout: 'pipe', stderr: 'pipe' },
	);

	if (tracked.exitCode !== 0) {
		mismatches.push(`git ls-files failed: ${tracked.stderr.toString().trim()}`);
	}

	for (const file of tracked.stdout.toString().split('\0').filter(Boolean)) {
		const directory = SOURCE_BUILT_PACKAGES.find((candidate) => file.startsWith(`${candidate}/`));

		const name = directory ? file.slice(directory.length + 1) : file;

		if (!directory || !SOURCE_BUILT_PACKAGE_FILES.has(name)) {
			mismatches.push(
				`${file}: ${directory} is built from src; track only its manifest, documents and tsconfig.types.json.`,
			);
		}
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
		`Package versions and metadata OK: ${Object.keys(PACKAGE_DIRS).join(', ')} at ${await releaseVersion(ROOT)}.`,
	);
}

export { AUTHOR, checkDependencyRanges, PACKAGE_DIRS, verifyPackageMetadata };
