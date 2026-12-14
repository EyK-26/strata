#!/usr/bin/env bun

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkTagAdmission, githubRunsFetcher } from './await-release-ci.ts';
import { fetchPublishedVersions } from './published-package-versions.ts';
import {
	checkReleaseReadiness,
	checkReleaseTarget,
	type PackageVersion,
	resolveLockstepVersion,
} from './release-readiness.ts';

const ROOT = join(import.meta.dir, '..');

const PACKAGE_FILES = [
	'packages/strata-core/package.json',
	'packages/strata-bootstrap/package.json',
	'packages/strata-cli/package.json',
	'packages/strata-starter/package.json',
	'packages/create-strata/package.json',
];

const args = process.argv.slice(2);

const requireCi = args.includes('--require-ci');

if (requireCi && (args.length !== 2 || !args[1]?.startsWith('v'))) {
	console.error('Usage: bun run release:admission v<version>');
	process.exit(1);
}

const checkNpm = requireCi || args.includes('--check-npm');

const tag = args.find((arg) => !arg.startsWith('--'));

const skipTarget = args.includes('--no-target-check');

const targetRef =
	args.find((arg) => arg.startsWith('--ref='))?.slice('--ref='.length) ?? 'origin/main';

const packages: PackageVersion[] = [];

for (const relativePath of PACKAGE_FILES) {
	const parsed = JSON.parse(await readFile(join(ROOT, relativePath), 'utf8')) as PackageVersion;

	packages.push({
		name: parsed.name,
		version: parsed.version,
		peerDependencies: parsed.peerDependencies,
	});
}

let publishedVersions: string[] | undefined;

if (checkNpm) {
	const perPackage = await Promise.all(packages.map((entry) => fetchPublishedVersions(entry.name)));

	publishedVersions = perPackage.flat();
}

async function git(gitArgs: string[]): Promise<string | null> {
	const proc = Bun.spawn(['git', ...gitArgs], { cwd: ROOT, stdout: 'pipe', stderr: 'ignore' });

	const [text, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

	return exitCode === 0 ? text.trim() : null;
}

async function readVersionsAt(ref: string): Promise<PackageVersion[] | null> {
	const entries: PackageVersion[] = [];

	for (const relativePath of PACKAGE_FILES) {
		const raw = await git(['show', `${ref}:${relativePath}`]);

		if (raw === null) {
			return null;
		}

		entries.push(JSON.parse(raw) as PackageVersion);
	}

	return entries;
}

const targetErrors: string[] = [];

if (tag !== undefined && !skipTarget) {
	const refPackages = await readVersionsAt(targetRef);

	const headOnRef = (await git(['merge-base', '--is-ancestor', 'HEAD', targetRef])) !== null;

	targetErrors.push(
		...checkReleaseTarget({
			ref: targetRef,
			refResolved: refPackages !== null,
			refVersion: refPackages === null ? null : resolveLockstepVersion(refPackages).version,
			workingTreeVersion: resolveLockstepVersion(packages).version,
			headOnRef,
		}),
	);
}

const result = checkReleaseReadiness({ packages, tag, publishedVersions });

const allErrors = [...result.errors, ...targetErrors];

if (allErrors.length > 0) {
	console.error(`Release readiness failed:\n${allErrors.map((e) => `- ${e}`).join('\n')}`);
	process.exit(1);
}

if (requireCi) {
	const token = process.env.GITHUB_TOKEN;

	if (!token) {
		console.error('Pre-tag admission requires a GITHUB_TOKEN with Actions read access.');
		process.exit(1);
	}

	try {
		const remote = await git(['ls-remote', '--exit-code', 'origin', 'refs/heads/main']);

		const commit = (await git(['rev-parse', 'HEAD'])) ?? '';

		await checkTagAdmission({
			commit,
			main: remote?.split('\t')[0] ?? '',
			clean: (await git(['status', '--porcelain'])) === '',
			fetchRuns: githubRunsFetcher('EyK-26/strata', token),
		});
		console.log(`Main CI and Security passed for ${commit}. Package checks passed for ${tag}.`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
} else {
	console.log(
		`Package checks passed for ${packages.length} packages at ${result.version}. Before tagging, run bun run release:admission v${result.version} to verify GitHub CI and Security.`,
	);
}
