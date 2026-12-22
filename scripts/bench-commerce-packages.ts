import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve, sep } from 'node:path';

import { checkReleaseReadiness } from './release-readiness';

export const packageFolders = {
	'@getstrata/core': 'strata-core',
	'@getstrata/bootstrap': 'strata-bootstrap',
	'@getstrata/cli': 'strata-cli',
	'@getstrata/starter': 'strata-starter',
	'create-strata': 'create-strata',
} as const;

export const runtimeNames = ['@getstrata/core', '@getstrata/bootstrap', '@getstrata/cli'] as const;

export const generatorNames = ['@getstrata/starter', 'create-strata'] as const;

export const packageNames = [...runtimeNames, ...generatorNames];

export type PackageName = keyof typeof packageFolders;

export type PackageArtifact = {
	name: PackageName;
	version: string;
	integrity: string;
	archive?: string;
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

export async function publishedArtifact(
	name: PackageName,
	version: string,
): Promise<PackageArtifact> {
	const response = await fetch(
		`https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
		{
			redirect: 'error',
			signal: AbortSignal.timeout(20000),
		},
	);

	assert(response.ok, `Cannot verify published ${name}@${version}: ${response.status}`);
	const manifest = await response.json();

	assert(manifest && typeof manifest === 'object' && 'name' in manifest && 'version' in manifest);
	packageIdentity(manifest, name, version);
	assert(
		'dist' in manifest &&
			manifest.dist &&
			typeof manifest.dist === 'object' &&
			'integrity' in manifest.dist,
	);
	const { integrity } = manifest.dist;

	assert(
		typeof integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity),
		`Invalid registry integrity for ${name}`,
	);

	return { name, version, integrity };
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

export function packGenerator(
	name: (typeof generatorNames)[number],
	root: string,
	destination: string,
) {
	const pack = Bun.spawnSync(['npm', 'pack', '--silent', '--pack-destination', destination], {
		cwd: join(root, 'packages', packageFolders[name]),
		timeout: 30000,
	});

	assert.equal(pack.exitCode, 0, pack.stderr.toString());
	const file = pack.stdout.toString().trim();

	assert(file === basename(file) && file.endsWith('.tgz'), `Invalid archive filename for ${name}`);

	return join(destination, file);
}

export function packageSpec(artifact: PackageArtifact) {
	return artifact.archive ? `file:${artifact.archive}` : artifact.version;
}

export function verifyPackageLock(
	root: string,
	artifact: PackageArtifact,
	spec: string,
	entry: unknown,
) {
	const { archive, name, integrity, version } = artifact;

	assert.equal(spec, packageSpec(artifact), `Wrong dependency spec for ${name}`);
	assert(Array.isArray(entry) && typeof entry[0] === 'string', `No lock entry for ${name}`);
	assert.equal(entry.at(-1), integrity, `Wrong lock integrity for ${name}`);

	if (archive) {
		assert(entry[0].startsWith(`${name}@`), `Wrong archive lock name for ${name}`);
		assert.equal(
			resolve(root, entry[0].slice(name.length + 1)),
			archive,
			`Wrong archive path for ${name}`,
		);
	} else {
		assert.equal(entry[0], `${name}@${version}`, `Wrong registry lock for ${name}`);
	}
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

		if (archive) {
			assert.equal(
				integrity(await readFile(archive)),
				artifact.integrity,
				`Archive changed for ${name}`,
			);
		}
	}
}

export async function verifyRuntimePeers(root: string) {
	const app = createRequire(join(root, 'package.json'));

	for (const [dependent, peers] of [
		['@getstrata/bootstrap', ['@getstrata/core']],
		['@getstrata/cli', ['@getstrata/core', '@getstrata/bootstrap']],
	] as const) {
		const inside = createRequire(join(root, 'node_modules', dependent, 'package.json'));

		for (const peer of peers) {
			assert.equal(
				await realpath(inside.resolve(peer)),
				await realpath(app.resolve(peer)),
				`${dependent} resolves a different ${peer} artifact`,
			);
		}
	}
}
