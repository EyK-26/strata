import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import { rewriteDeclarationTree } from './rewrite-declaration-specifiers';

const ROOT = resolve(import.meta.dir, '..');

/**
 * `package` is what is published. `sources` has the same public paths and command line served
 * from this checkout's sources, plus the internal ones: what a generated application needs when a
 * test inside it reaches past the public API.
 */
const KINDS = ['package', 'sources'] as const;

type Kind = (typeof KINDS)[number];

type Archive = { file: string; sha256: string; manifestSha256: string };

type ArchiveManifest = { version: 1; root: string; archives: Record<Kind, Archive> };

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const MANIFEST = join(ROOT, 'packages/strata-framework/package.json');

/**
 * Declarations for every module of the checkout at `root`. An application's compiler would read
 * the sources under its own settings, and the published build declares only what is public.
 */
async function emitDeclarations(root: string, outDir: string): Promise<void> {
	const framework = join(root, 'packages/strata-framework');

	// Beside the build's configuration, so that types resolve as they do there.
	const config = join(framework, `tsconfig.sources-${crypto.randomUUID()}.json`);

	await writeFile(
		config,
		JSON.stringify({
			extends: './tsconfig.build.json',
			compilerOptions: { outDir },
			include: ['src/*.ts', '../../src/core/**/*.ts', '../../src/bootstrap/**/*.ts*'],
		}),
	);

	try {
		const compiled = Bun.spawnSync(
			[process.execPath, join(root, 'node_modules/typescript/bin/tsc'), '-p', config],
			{ cwd: framework },
		);

		assert.ok(compiled.success, `Source declarations failed: ${compiled.stdout}${compiled.stderr}`);
	} finally {
		await rm(config, { force: true });
	}

	await rewriteDeclarationTree(outDir);
}

/** A copy of the framework package of the checkout at `root` that is its own sources. */
async function stageSources(directory: string, root = ROOT): Promise<string> {
	const staged = join(directory, 'framework-sources');

	const framework = join(root, 'packages/strata-framework');

	for (const [from, to] of [
		[join(root, 'src/core'), 'src/core'],
		[join(root, 'src/bootstrap'), 'src/bootstrap'],
		[join(framework, 'src'), 'src/public'],
		[join(framework, 'cli'), 'cli'],
		[join(framework, 'README.md'), 'README.md'],
	] as const) {
		await cp(from, join(staged, to), { recursive: true });
	}

	const manifest = JSON.parse(await readFile(join(framework, 'package.json'), 'utf8'));

	await emitDeclarations(root, join(staged, 'dist/types'));

	const entry = (source: string, types: string) => ({
		types: `./dist/types/${types}.d.ts`,
		default: source,
	});

	const exports = Object.fromEntries(
		Object.keys(manifest.exports).map((path) => [
			path,
			entry(`./src/public/${path.slice(2)}.ts`, `packages/strata-framework/src/${path.slice(2)}`),
		]),
	);

	await writeFile(
		join(staged, 'package.json'),
		JSON.stringify({
			...manifest,
			bin: { strata: 'cli/cli.ts' },
			files: ['src', 'cli', 'dist/types'],
			imports: {
				'#core/*': './src/core/*.ts',
				'#bootstrap/*': './src/bootstrap/*.ts',
				'#cli/*': './cli/*.ts',
			},
			exports: {
				...exports,
				'./core/*': entry('./src/core/*.ts', 'src/core/*'),
				'./bootstrap/*': entry('./src/bootstrap/*.ts', 'src/bootstrap/*'),
			},
			scripts: {},
		}),
	);

	return staged;
}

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

async function packCandidate(kind: Kind, destination: string): Promise<string> {
	const cwd =
		kind === 'package' ? join(ROOT, 'packages/strata-framework') : await stageSources(destination);

	const child = Bun.spawn(['npm', 'pack', '--silent', '--pack-destination', destination], {
		cwd,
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
			assert.equal(terminal.value, 0, `Candidate ${kind} pack failed: ${stdout}\n${stderr}`);
		} catch (error) {
			errors.push(error);
		}
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length > 1) {
		throw new AggregateError(errors, `Candidate ${kind} packing failed.`);
	}

	const file = stdout.trim().split('\n').at(-1);

	assert.ok(file && file === basename(file) && file.endsWith('.tgz'), `Invalid ${kind} tarball`);

	// Both kinds have the package's name and version, so npm names them alike.
	const named = join(destination, `${kind}-${file}`);

	await rename(join(destination, file), named);

	return named;
}

/** One immutable archive set per E2E invocation, never a persistent cross-commit cache. */
async function prepareCandidatePackages(directory: string): Promise<void> {
	const archives = {} as Record<Kind, Archive>;

	for (const kind of KINDS) {
		const file = await packCandidate(kind, directory);

		archives[kind] = {
			file: basename(file),
			sha256: digest(await readFile(file)),
			manifestSha256: digest(await readFile(MANIFEST)),
		};
		await chmod(file, 0o444);
	}

	const manifest: ArchiveManifest = { version: 1, root: await realpath(ROOT), archives };

	await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest), {
		flag: 'wx',
		mode: 0o444,
	});
}

async function candidatePackage(kind: Kind, destination: string): Promise<string> {
	const directory = process.env.STRATA_TEST_PACKAGE_DIR;

	if (!directory) {
		return packCandidate(kind, destination);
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
	const archive = manifest.archives[kind];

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

type InstallManifest = {
	dependencies: Record<string, string>;
	imports?: Record<string, string>;
};

/**
 * Point an application's manifest at the given framework package. `sources` also gives the
 * application's own files the internal paths, resolved to the one installed copy.
 */
function useStrataPackage(manifest: InstallManifest, target: string, kind: Kind): void {
	manifest.dependencies['@getstrata/framework'] = `file:${target}`;

	if (kind === 'sources') {
		manifest.imports = {
			...manifest.imports,
			'#core/*': '@getstrata/framework/core/*',
			'#bootstrap/*': '@getstrata/framework/bootstrap/*',
		};
	}
}

export type { Kind };
export { candidatePackage, prepareCandidatePackages, stageSources, useStrataPackage };

// `bun scripts/candidate-packages.ts <checkout> <destination>` packs another checkout's sources.
if (import.meta.main) {
	const [checkout = ROOT, destination = '.'] = process.argv.slice(2);

	const staging = await mkdtemp(join(tmpdir(), 'strata-sources-'));

	try {
		const packed = Bun.spawnSync(
			['npm', 'pack', '--silent', '--pack-destination', resolve(destination)],
			{ cwd: await stageSources(staging, resolve(checkout)), stderr: 'inherit' },
		);

		assert.equal(packed.exitCode, 0, 'npm pack failed');
		console.log(join(resolve(destination), packed.stdout.toString().trim()));
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}
