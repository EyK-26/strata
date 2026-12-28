import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';

import { installerEnvironment } from './installer-environment';
import { checkReleaseReadiness } from './release-readiness';

export const packageFolders = {
	'@getstrata/framework': 'strata-framework',
	'create-strata': 'create-strata',
} as const;

export const runtimeNames = ['@getstrata/framework'] as const;

export const generatorNames = ['create-strata'] as const;

export const packageNames = [...runtimeNames, ...generatorNames];

export type PackageName = keyof typeof packageFolders;

export type PackageArtifact = {
	name: PackageName;
	version: string;
	integrity: string;
	archive: string;
};

/** The framework one side runs: the sources of `checkout`, identified by their bytes. */
export type FrameworkSources = {
	name: (typeof runtimeNames)[number];
	integrity: string;
	checkout: string;
};

export function validatePackageVersion(
	manifests: ReadonlyArray<{
		name: string;
		version: string;
		peerDependencies?: Record<string, string>;
	}>,
) {
	assert.deepEqual(
		manifests.map(({ name }) => name),
		packageNames,
		'Wrong local package names',
	);
	const { version, errors } = checkReleaseReadiness({ packages: manifests });

	assert(version && errors.length === 0, errors.join('\n'));

	return version;
}

export function packageIdentity(
	manifest: { name?: unknown; version?: unknown },
	name: PackageName,
	version: string,
) {
	assert.equal(manifest.name, name, `Wrong package name for ${name}`);
	assert.equal(manifest.version, version, `Wrong package version for ${name}`);
}

function run(cwd: string, command: string[], timeout = 60000) {
	const child = Bun.spawnSync(command, { cwd, env: installerEnvironment(), timeout });

	assert.equal(child.exitCode, 0, `${command.join(' ')} failed: ${child.stderr.toString()}`);

	return child.stdout.toString().trim();
}

export function resolveCommit(root: string, commit: string) {
	return run(root, ['git', 'rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`]);
}

/** The committed files of `commit`, with nothing of the working tree. */
export async function extractCommit(root: string, commit: string, destination: string) {
	const tar = `${destination}.tar`;

	await mkdir(destination);
	run(root, ['git', 'archive', '--format=tar', `--output=${tar}`, commit]);
	run(destination, ['tar', '-xf', tar]);
	await rm(tar);
}

function integrity(bytes: Uint8Array) {
	return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

export async function packedArtifact(
	name: PackageName,
	version: string,
	file: string,
): Promise<PackageArtifact> {
	const archive = await realpath(file);

	const hash = integrity(await readFile(archive));

	const manifest = Bun.spawnSync(['tar', '-xOzf', archive, 'package/package.json'], {
		timeout: 10000,
	});

	assert.equal(manifest.exitCode, 0, `Cannot read packed manifest for ${name}: ${manifest.stderr}`);
	packageIdentity(JSON.parse(manifest.stdout.toString()), name, version);
	assert.equal(integrity(await readFile(archive)), hash, `Archive changed for ${name}`);

	return { name, version, archive, integrity: hash };
}

export async function frameworkSources(checkout: string): Promise<FrameworkSources> {
	const hash = createHash('sha512');

	const files = ['src', 'packages/strata-framework/src', 'packages/strata-framework/cli']
		.flatMap((directory) => Array.from(new Bun.Glob(`${directory}/**/*`).scanSync(checkout)))
		.sort();

	assert(files.length > 0, `No framework sources in ${checkout}`);

	for (const file of [...files, 'packages/strata-framework/package.json']) {
		const bytes = await readFile(join(checkout, file));

		hash.update(`${file}\0${bytes.length}\0`).update(bytes);
	}

	return { name: '@getstrata/framework', integrity: `sha512-${hash.digest('base64')}`, checkout };
}

/**
 * Build the checkout at `source` and pack its generator into `destination`. The workloads reach
 * past the public API, so their applications run the framework of the checkout, not a package.
 */
export async function buildGenerator(source: string, destination: string) {
	const version = validatePackageVersion(
		await Promise.all(
			packageNames.map((name) =>
				Bun.file(join(source, 'packages', packageFolders[name], 'package.json')).json(),
			),
		),
	);

	await mkdir(destination);
	run(source, [process.execPath, 'run', 'build:packages'], 600000);

	const artifacts: PackageArtifact[] = [];

	for (const name of generatorNames) {
		const directory = join(source, 'packages', packageFolders[name]);

		const file = run(directory, ['npm', 'pack', '--silent', '--pack-destination', destination]);

		assert(
			file === basename(file) && file.endsWith('.tgz'),
			`Invalid archive filename for ${name}`,
		);
		artifacts.push(await packedArtifact(name, version, join(destination, file)));
	}

	return artifacts;
}

/** A file as `commit` has it. */
export function committedFile(root: string, commit: string, file: string) {
	const child = Bun.spawnSync(['git', 'show', `${commit}:${file}`], {
		cwd: root,
		env: installerEnvironment(),
	});

	assert.equal(child.exitCode, 0, `Cannot read ${file} of ${commit}: ${child.stderr}`);

	return child.stdout;
}

export function packageSpec(artifact: PackageArtifact) {
	return `file:${artifact.archive}`;
}

export function verifyPackageLock(
	root: string,
	artifact: PackageArtifact,
	spec: string,
	entry: unknown,
) {
	const { archive, name, integrity } = artifact;

	assert.equal(spec, packageSpec(artifact), `Wrong dependency spec for ${name}`);
	assert(Array.isArray(entry) && typeof entry[0] === 'string', `No lock entry for ${name}`);
	assert.equal(entry.at(-1), integrity, `Wrong lock integrity for ${name}`);
	assert(entry[0].startsWith(`${name}@`), `Wrong archive lock name for ${name}`);
	assert.equal(
		resolve(root, entry[0].slice(name.length + 1)),
		archive,
		`Wrong archive path for ${name}`,
	);
}

export async function verifyInstall(root: string, artifacts: readonly PackageArtifact[]) {
	const manifest = await Bun.file(join(root, 'package.json')).json();

	const lock = Bun.JSONC.parse(await Bun.file(join(root, 'bun.lock')).text()) as {
		packages: Record<string, unknown>;
	};

	const installedRoot = await realpath(join(root, 'node_modules'));

	for (const artifact of artifacts) {
		const { name, version, archive } = artifact;

		const location = await realpath(join(installedRoot, name));

		assert(location.startsWith(installedRoot + sep), `${name} resolves outside the consumer`);
		packageIdentity(await Bun.file(join(location, 'package.json')).json(), name, version);
		verifyPackageLock(root, artifact, manifest.dependencies[name], lock.packages[name]);
		assert.equal(
			integrity(await readFile(archive)),
			artifact.integrity,
			`Archive changed for ${name}`,
		);
	}
}
