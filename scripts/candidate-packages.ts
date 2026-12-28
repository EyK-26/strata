import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');

type Archive = { file: string; sha256: string; manifestSha256: string };

type ArchiveManifest = { version: 1; root: string; archive: Archive };

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const MANIFEST = join(ROOT, 'packages/strata-framework/package.json');

type PackChild = ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;

/** A rejected exit observer leaves this exact packer/destination owned, not cleaned. */
export class CandidatePackageOwnershipError extends AggregateError {
	readonly disposition = 'unresolved';
	readonly pid: number;
	readonly #child: PackChild;
	constructor(
		errors: unknown[],
		readonly destination: string,
		child: PackChild,
	) {
		super(errors, 'Candidate pack termination is unconfirmed; destination retained.');
		this.pid = child.pid;
		this.#child = child;
	}
	requestStop(): void {
		this.#child.kill('SIGTERM');
	}
}

async function packCandidate(destination: string): Promise<string> {
	const child = Bun.spawn(['npm', 'pack', '--silent', '--pack-destination', destination], {
		cwd: join(ROOT, 'packages/strata-framework'),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30000,
	});

	// Packing may already be writing into a fixture directory: join exit and BOTH
	// streams even if one observer fails before allowing its caller to remove it.
	const stopErrors: unknown[] = [];

	const exited = child.exited.catch((reason) => {
		try {
			child.kill('SIGTERM');
		} catch (error) {
			stopErrors.push(error);
		}
		throw reason;
	});

	const results = await Promise.allSettled([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		exited,
	] as const);

	const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

	errors.push(...stopErrors);
	const [out, err, terminal] = results;

	const stdout = out.status === 'fulfilled' ? out.value : '';

	const stderr = err.status === 'fulfilled' ? err.value : '';

	if (terminal.status === 'rejected') {
		throw new CandidatePackageOwnershipError(errors, destination, child);
	}

	if (terminal.status === 'fulfilled') {
		try {
			assert.equal(terminal.value, 0, `Candidate pack failed: ${stdout}\n${stderr}`);
		} catch (error) {
			errors.push(error);
		}
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length > 1) {
		throw new AggregateError(errors, 'Candidate packing failed.');
	}

	const file = stdout.trim().split('\n').at(-1);

	assert.ok(file && file === basename(file) && file.endsWith('.tgz'), 'Invalid tarball');

	return join(destination, file);
}

/** One immutable archive set per E2E invocation, never a persistent cross-commit cache. */
async function prepareCandidatePackages(directory: string): Promise<void> {
	const file = await packCandidate(directory);

	const archive = {
		file: basename(file),
		sha256: digest(await readFile(file)),
		manifestSha256: digest(await readFile(MANIFEST)),
	};

	await chmod(file, 0o444);

	const manifest: ArchiveManifest = { version: 1, root: await realpath(ROOT), archive };

	await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest), {
		flag: 'wx',
		mode: 0o444,
	});
}

async function candidatePackage(destination: string): Promise<string> {
	const directory = process.env.STRATA_TEST_PACKAGE_DIR;

	if (!directory) {
		return packCandidate(destination);
	}

	const manifest = JSON.parse(
		await readFile(join(directory, 'manifest.json'), 'utf8'),
	) as ArchiveManifest;

	assert.equal(manifest.version, 1, 'Unsupported candidate archive manifest');
	assert.equal(
		manifest.root,
		await realpath(ROOT),
		'Candidate archives belong to another checkout',
	);
	const { archive } = manifest;

	assert.ok(archive && archive.file === basename(archive.file) && archive.file.endsWith('.tgz'));
	assert.equal(
		archive.manifestSha256,
		digest(await readFile(MANIFEST)),
		'Package changed during acceptance',
	);
	const file = join(directory, archive.file);

	assert.equal(
		digest(await readFile(file)),
		archive.sha256,
		'Candidate archive changed during acceptance',
	);

	return file;
}

type InstallManifest = { dependencies: Record<string, string> };

/** Point an application's manifest at the given framework package. */
function useStrataPackage(manifest: InstallManifest, target: string): void {
	manifest.dependencies['@getstrata/framework'] = `file:${target}`;
}

export { candidatePackage, prepareCandidatePackages, useStrataPackage };
