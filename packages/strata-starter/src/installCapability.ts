import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { environmentAddition, settingKeys } from '../../strata-cli/src/environmentFile.ts';

import { formatGeneratedTree } from './copy.ts';
import { compileStarterFeatures, type StarterFeaturePlan } from './featurePlan.ts';
import { renderCapabilityMigration } from './renderMigrations.ts';
import type { GenerateOptions, StarterLayers } from './types.ts';
import {
	inventoryGuidance,
	MAINTAINED_BASELINE,
	majorOf,
	releaseOf,
	STARTER_VERSION,
} from './version.ts';

const inventory = '.strata/generator.json';

const manifest = 'strata.layers.json';

const migrations = 'src/db/migrations';

type Render = (options: GenerateOptions, formatter?: 'bun') => StarterFeaturePlan;

interface Change {
	file: string;
	original?: string;
	content: string;
}

function read(root: string, file: string) {
	let path = root;

	const parts = file.split('/');

	if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) {
		throw new Error(`Invalid starter path: ${file}`);
	}

	for (const [index, part] of parts.entries()) {
		path = join(path, part);
		const entry = lstatSync(path, { throwIfNoEntry: false });

		if (!entry) {
			return;
		}

		if (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) {
			throw new Error(`Unexpected file type at ${path}`);
		}
	}

	return readFileSync(path, 'utf8');
}

export { read as readStarterFile };

export function required(root: string, file: string): string {
	const value = read(root, file);

	if (value === undefined) {
		throw new Error(`Missing generated file: ${file}`);
	}

	return value;
}

function enable(command: string, layers: StarterLayers): StarterLayers | undefined {
	if (
		layers.frontend === 'react'
			? !['cookie', 'cookie-token'].includes(layers.auth)
			: layers.auth !== 'token'
	) {
		throw new Error('Installers require a current React or API starter.');
	}

	switch (command) {
		case 'install:passkeys':
			return layers.passkeys ? undefined : { ...layers, passkeys: true };
		case 'install:api':
			return layers.auth === 'cookie' ? { ...layers, auth: 'cookie-token' } : undefined;
		case 'install:oidc':
		case 'install:saml':
		case 'install:scim': {
			const key =
				command === 'install:oidc' ? 'oidc' : command === 'install:saml' ? 'saml' : 'scim';

			if (layers.extras[key]) {
				return;
			}

			return { ...layers, extras: { ...layers.extras, [key]: true } };
		}
		default:
			throw new Error(
				'Choose install:api, install:passkeys, install:oidc, install:saml or install:scim.',
			);
	}
}

function migrationName(root: string, command: string): string {
	const last = readdirSync(join(root, migrations))
		.filter((file) => /\.(js|ts)$/.test(file) && !file.endsWith('.d.ts'))
		.sort()
		.at(-1);

	const prefix = last?.match(/^(\d+)_/)?.[1];

	if (!prefix || !last) {
		throw new Error('Expected numbered starter migrations.');
	}

	const next = String(BigInt(prefix) + 1n).padStart(prefix.length, '0');

	// Never insert a new file ahead of an application migration at a width boundary.
	if (next <= last) {
		throw new Error('Migration numbering exhausted. Choose a wider prefix before installing.');
	}

	return `${next}_install_${command.slice(8)}`;
}

export function parseInventory(source: string) {
	const data: {
		version: number;
		starter: string;
		adoptedStarter?: string;
		formatter?: 'bun';
		emittedArtifacts: string[];
	} = JSON.parse(source);

	if (
		data?.version !== 1 ||
		typeof data.starter !== 'string' ||
		!/^\d+\.\d+\.\d+$/.test(data.starter) ||
		(data.adoptedStarter !== undefined &&
			(releaseOf(data.adoptedStarter) !== data.adoptedStarter ||
				majorOf(data.starter) < MAINTAINED_BASELINE ||
				Bun.semver.order(data.adoptedStarter, data.starter) <= 0)) ||
		(data.formatter !== undefined && data.formatter !== 'bun') ||
		!Array.isArray(data.emittedArtifacts) ||
		!data.emittedArtifacts.every((item) => typeof item === 'string')
	) {
		throw new Error(`Unsupported generator inventory. ${inventoryGuidance}`);
	}

	return data;
}

/** Installers own newly introduced dependencies, not the rest of the app's package metadata. */
function packageAddition(expected: string, content: string, original: string): string {
	const before: { dependencies: Record<string, string> } = JSON.parse(expected);

	const after: { dependencies: Record<string, string> } = JSON.parse(content);

	const current: { dependencies?: Record<string, string> } = JSON.parse(original);

	if (
		!current ||
		typeof current !== 'object' ||
		!current.dependencies ||
		Array.isArray(current.dependencies) ||
		typeof current.dependencies !== 'object' ||
		!Object.values(current.dependencies).every((value) => typeof value === 'string') ||
		JSON.stringify({ ...before, dependencies: undefined }) !==
			JSON.stringify({ ...after, dependencies: undefined }) ||
		Object.entries(before.dependencies).some(([name, value]) => after.dependencies[name] !== value)
	) {
		throw new Error(
			'Cannot update package.json. Resolve conflicting dependency changes before installing.',
		);
	}

	for (const [name, value] of Object.entries(after.dependencies)) {
		if (Object.hasOwn(before.dependencies, name)) {
			continue;
		}

		if (Object.hasOwn(current.dependencies, name) && current.dependencies[name] !== value) {
			throw new Error(
				`Cannot update package.json: ${name} must be ${value}. Resolve this dependency conflict before installing.`,
			);
		}

		current.dependencies[name] = value;
	}

	const indent = /^([\t ]+)"/m.exec(original)?.[1] ?? 2;

	return JSON.stringify(current, null, indent) + (original.endsWith('\n') ? '\n' : '');
}

function capabilityFileChanges(
	root: string,
	oldDir: string,
	newDir: string,
	owned: ReadonlySet<string>,
): Change[] {
	const changes: Change[] = [];

	// Only the freshly rendered inventory supplies paths to read or write.
	for (const file of parseInventory(required(newDir, inventory)).emittedArtifacts) {
		if (
			file === '.env' ||
			file === inventory ||
			file === manifest ||
			file.startsWith(`${migrations}/`)
		) {
			continue;
		}

		let expected = read(oldDir, file);

		let content = required(newDir, file);

		if (expected === content) {
			continue;
		}

		const original = read(root, file);

		if (file === 'package.json' && expected && original && owned.has(file)) {
			content = packageAddition(expected, content, original);
			expected = original;
		}

		if (original !== expected || (expected !== undefined && !owned.has(file))) {
			throw new Error(`Cannot update ${file}. Resolve local changes before installing.`);
		}

		changes.push({ file, original, content });
	}

	return changes;
}

function requireStarterMigrations(root: string) {
	required(root, `${migrations}/0001_starter_schema.ts`);
	required(root, `${migrations}/0008_auth_credential_indexes.ts`);
}

function changesFor(
	root: string,
	command: string,
	oldDir: string,
	newDir: string,
	before: StarterFeaturePlan,
	after: StarterFeaturePlan,
	previous: string,
): Change[] {
	const data = parseInventory(previous);

	const owned = new Set(data.emittedArtifacts);

	// Never change an existing migration, even when it still matches the template.
	requireStarterMigrations(root);
	const migration = renderCapabilityMigration(before, after);

	let migrationFile: string | undefined;

	if (migration) {
		const name = migrationName(root, command);

		migrationFile = `${migrations}/${name}.ts`;
		writeFileSync(join(newDir, migrationFile), migration(name), { flag: 'wx' });
	}

	// Reproduce the CLI's exact bytes without ever formatting application files in place.
	if (data.formatter) {
		formatGeneratedTree(oldDir);
		formatGeneratedTree(newDir);
	}

	const changes = capabilityFileChanges(root, oldDir, newDir, owned);

	if (migrationFile) {
		changes.push({ file: migrationFile, content: required(newDir, migrationFile) });
	}

	for (const { file } of changes) {
		owned.add(file);
	}

	const updated = JSON.stringify({ ...data, emittedArtifacts: [...owned].sort() }, null, 2);

	if (previous !== `${updated}\n`) {
		changes.push({ file: inventory, original: previous, content: `${updated}\n` });
	}

	return changes;
}

export function applyChanges(
	root: string,
	changes: Change[],
	{
		move = renameSync,
		place = linkSync,
		deviceOf = (path: string) => lstatSync(path).dev,
	}: {
		deviceOf?: (path: string) => number;
		move?: (from: string, to: string) => void;
		place?: (from: string, to: string) => void;
	} = {},
) {
	// A fixed private staging directory also prevents overlapping installer commits.
	const staging = join(root, '.strata/install-pending');

	if (!lstatSync(join(root, '.strata')).isDirectory()) {
		throw new Error('Unexpected file type at .strata');
	}

	try {
		mkdirSync(staging, { mode: 0o700 });
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
			throw new Error(`Another installation is pending in ${staging}.`);
		}

		throw error;
	}

	const completed: Array<{
		index: number;
		change: Change;
		mode: number;
		saved: boolean;
		installed: boolean;
	}> = [];

	const created: string[] = [];

	let clean = true;

	try {
		// If recovery is needed, numbered backups may contain .env secrets.
		writeFileSync(join(staging, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });

		for (const change of changes) {
			read(root, change.file);
		}

		// Exercise both commit and restoration operations before moving any application file.
		// Staging is inside the app, but mounted target subdirectories may be on another device.
		try {
			const device = deviceOf(staging);

			for (const change of changes) {
				let path = join(root, change.file);

				while (!lstatSync(path, { throwIfNoEntry: false })) {
					path = dirname(path);
				}

				if (deviceOf(path) !== device) {
					throw new Error(`${change.file} is on a different filesystem from .strata.`);
				}
			}

			const source = join(staging, 'probe');

			const saved = join(staging, 'probe.old');

			const linked = join(staging, 'probe.link');

			writeFileSync(source, 'filesystem preflight\n', { flag: 'wx', mode: 0o400 });
			move(source, saved);
			place(saved, linked);
			let exclusive = false;

			try {
				place(saved, linked);
			} catch (error) {
				if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
					throw error;
				}

				exclusive = true;
			}

			if (!exclusive || lstatSync(saved).ino !== lstatSync(linked).ino) {
				throw new Error('Exclusive hard links are not supported.');
			}

			move(saved, source);
			rmSync(source);
			rmSync(linked);
		} catch (cause) {
			throw new Error(
				'Filesystem preflight failed. Use an application filesystem that supports exclusive hard links and same-filesystem renames. No application files were changed.',
				{ cause },
			);
		}

		const prepared = changes.map((change, index) => {
			if (read(root, change.file) !== change.original) {
				throw new Error(`Local changes in ${change.file}.`);
			}

			const target = join(root, change.file);

			const originalMode =
				change.original === undefined ? undefined : lstatSync(target).mode & 0o777;

			// A replacement dotenv file is readable only by its owner, including on older apps.
			const mode =
				change.file === '.env'
					? 0o400 | ((originalMode ?? 0o600) & 0o200)
					: (originalMode ?? 0o644);

			writeFileSync(join(staging, String(index)), change.content, { flag: 'wx', mode });
			// The umask applies to `mode` on create; generated files get the stated mode.
			chmodSync(join(staging, String(index)), mode);

			return { change, mode, originalMode };
		});

		// Record which original path each numbered backup belongs to if disk recovery is needed.
		writeFileSync(
			join(staging, 'files.json'),
			`${JSON.stringify(
				changes.map(({ file }) => file),
				null,
				2,
			)}\n`,
			{ flag: 'wx', mode: 0o600 },
		);

		for (const [index, { change, mode, originalMode }] of prepared.entries()) {
			const target = join(root, change.file);

			if (read(root, change.file) !== change.original) {
				throw new Error(`Concurrent change in ${change.file}.`);
			}

			const first = mkdirSync(dirname(target), { recursive: true });

			if (first) {
				const directories: string[] = [];

				for (let path = dirname(target); ; path = dirname(path)) {
					directories.push(path);

					if (!relative(first, path)) {
						break;
					}
				}

				created.unshift(...directories);
				for (const path of directories) {
					chmodSync(path, 0o755);
				}
			}

			const entry = { index, change, mode, saved: false, installed: false };

			completed.push(entry);

			if (change.original !== undefined) {
				const backup = join(staging, `${index}.old`);

				move(target, backup);
				entry.saved = true;
				const original = lstatSync(backup);

				if (
					!original.isFile() ||
					(original.mode & 0o777) !== originalMode ||
					readFileSync(backup, 'utf8') !== change.original
				) {
					throw new Error(`Concurrent change in ${change.file}.`);
				}
			}

			// A path created by another writer since preflight must not be overwritten.
			place(join(staging, String(index)), target);
			entry.installed = true;
		}
	} catch (error) {
		const failures = [];

		for (const { index, change, mode, saved, installed } of completed.reverse()) {
			try {
				const target = join(root, change.file);

				if (installed) {
					const current = lstatSync(target);

					const staged = lstatSync(join(staging, String(index)));

					if (
						current.dev !== staged.dev ||
						current.ino !== staged.ino ||
						(current.mode & 0o777) !== mode ||
						read(root, change.file) !== change.content
					) {
						throw new Error(`Concurrent change in ${change.file} during rollback.`);
					}

					rmSync(target);
				}

				if (saved) {
					place(join(staging, `${index}.old`), target);
				}
			} catch (rollback) {
				failures.push(rollback);
			}
		}

		for (const path of created) {
			try {
				rmdirSync(path);
			} catch (rollback) {
				failures.push(rollback);
			}
		}

		if (failures.length > 0) {
			clean = false;
			throw new AggregateError(
				[error, ...failures],
				`Restore saved files from ${staging}, using its files.json to identify the original paths.`,
			);
		}

		throw error;
	} finally {
		if (clean) {
			rmSync(staging, { recursive: true, force: true });
		}
	}
}

function frameworkDeclarations(root: string): [string, unknown][] {
	const pkg: { dependencies?: Record<string, unknown> } | null = JSON.parse(
		required(root, 'package.json'),
	);

	return ['@getstrata/core', '@getstrata/bootstrap', '@getstrata/cli'].map((name) => [
		name,
		pkg?.dependencies?.[name],
	]);
}

function matchesMajor(declaration: unknown, major: number): boolean {
	const release = releaseOf(declaration);

	return release !== undefined && majorOf(release) === major;
}

function requireFrameworkMajor(declarations: [string, unknown][], major: number, command: string) {
	for (const [name, value] of declarations) {
		if (!matchesMajor(value, major)) {
			const label =
				typeof value === 'string' ? value : value === undefined ? '(missing)' : '(invalid)';

			throw new Error(
				`Cannot run ${command} with ${name}=${label}. Use a stable ${major}.x version, caret or tilde range, then retry.`,
			);
		}
	}
}

function installedRelease(root: string, command: string, data: ReturnType<typeof parseInventory>) {
	const release = data.adoptedStarter ?? data.starter;

	const major = majorOf(release);

	const current = majorOf(STARTER_VERSION);

	if (major < MAINTAINED_BASELINE) {
		throw new Error(
			`This app was generated by create-strata ${release}. Start from a fresh maintained starter and database. Run bunx create-strata@${STARTER_VERSION} upgrade:plan to check whether the recorded layers can be reproduced. See https://github.com/EyK-26/strata/blob/main/docs/UPGRADING.md.`,
		);
	}

	const declarations = frameworkDeclarations(root);

	if (major === current) {
		requireFrameworkMajor(declarations, major, command);

		return release;
	}

	const baseline = data.adoptedStarter
		? `This app adopted create-strata ${major}.x`
		: `This app was generated by create-strata ${major}.x`;

	if (declarations.every(([, value]) => matchesMajor(value, major))) {
		throw new Error(
			`${baseline} and this is ${STARTER_VERSION}. Run bunx create-strata@${major} ${command}.`,
		);
	}

	if (major < current && declarations.every(([, value]) => matchesMajor(value, current))) {
		throw new Error(
			`${baseline}, and its framework dependencies now target ${current}.x. Review bunx create-strata@${STARTER_VERSION} upgrade:diff and run bunx create-strata@${STARTER_VERSION} upgrade:adopt --apply before retrying ${command}.`,
		);
	}

	throw new Error(
		`${baseline}. Align @getstrata/core, @getstrata/bootstrap and @getstrata/cli to the release you are qualifying, and review upgrade:plan from its generator.`,
	);
}

export function adoptStarter(
	root: string,
	base: Omit<GenerateOptions, 'targetDir'>,
	render: Render,
) {
	const previous = required(root, inventory);

	const data = parseInventory(previous);

	const baseline = data.adoptedStarter ?? data.starter;

	if (majorOf(data.starter) < MAINTAINED_BASELINE) {
		throw new Error(
			`This app was generated by create-strata ${data.starter}. ${inventoryGuidance}`,
		);
	}

	const order = Bun.semver.order(STARTER_VERSION, baseline);

	if (order < 0) {
		throw new Error(
			`The installer baseline is already ${baseline}. Use its generator or a later release.`,
		);
	}

	requireFrameworkMajor(frameworkDeclarations(root), majorOf(STARTER_VERSION), 'upgrade:adopt');

	if (order === 0) {
		return false;
	}

	const scratch = mkdtempSync(join(tmpdir(), 'strata-adopt-'));

	try {
		const oldDir = join(scratch, 'baseline');

		const options = { ...base, starterVersion: STARTER_VERSION };

		const before = render({ ...options, targetDir: oldDir }, data.formatter);

		if (required(oldDir, manifest) !== required(root, manifest)) {
			throw new Error(
				`Cannot adopt with differences in ${manifest}. Compare it with the target reference.`,
			);
		}

		requireStarterMigrations(root);
		const owned = new Set(data.emittedArtifacts);

		for (const command of [
			'install:api',
			'install:passkeys',
			'install:oidc',
			'install:saml',
			'install:scim',
		]) {
			if (
				before.layers.frontend === 'api' &&
				(command === 'install:oidc' || command === 'install:saml')
			) {
				continue;
			}

			const layers = enable(command, before.layers);

			if (!layers) {
				continue;
			}

			const newDir = join(scratch, command.slice(8));

			render({ ...options, layers, targetDir: newDir }, data.formatter);
			capabilityFileChanges(root, oldDir, newDir, owned);
		}

		applyChanges(root, [
			{
				file: inventory,
				original: previous,
				content: `${JSON.stringify({ ...data, adoptedStarter: STARTER_VERSION }, null, 2)}\n`,
			},
		]);

		return true;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** Stage the local secrets in the same private transaction as the capability manifest. */
function stageSettings(root: string, changes: Change[]): void {
	const example = changes.find((change) => change.file === '.env.example');

	if (!example) {
		return;
	}

	const before = settingKeys(example.original ?? '');

	const introduced = new Set([...settingKeys(example.content)].filter((key) => !before.has(key)));

	const original = introduced.size > 0 ? read(root, '.env') : undefined;

	if (original === undefined) {
		return;
	}

	const { addition } = environmentAddition(example.content, original, introduced);

	if (addition) {
		changes.push({ file: '.env', original, content: original + addition });
	}
}

export function installCapability(
	root: string,
	command: string,
	templateRoot: string,
	render: Render,
): string[] {
	const previousManifest = required(root, manifest);

	const data: { generatedBy: string; name: string; layers: StarterLayers } =
		JSON.parse(previousManifest);

	if (data.generatedBy !== 'create-strata' || typeof data.name !== 'string') {
		throw new Error('Run the installer in a generated Strata project.');
	}

	const previousInventory = required(root, inventory);

	const release = installedRelease(root, command, parseInventory(previousInventory));

	const current = compileStarterFeatures(data.layers);

	const layers = enable(command, current.layers);

	if (!layers) {
		return [];
	}

	compileStarterFeatures(layers);
	const scratch = mkdtempSync(join(tmpdir(), 'strata-capability-'));

	try {
		const oldDir = join(scratch, 'before');

		const newDir = join(scratch, 'after');

		const base = { projectName: data.name, templateRoot, starterVersion: release };

		const before = render({ ...base, layers: current.layers, targetDir: oldDir });

		if (required(oldDir, manifest) !== previousManifest) {
			throw new Error(`Cannot update ${manifest}. Resolve local changes before installing.`);
		}

		const after = render({ ...base, layers, targetDir: newDir });

		const changes = changesFor(root, command, oldDir, newDir, before, after, previousInventory);

		stageSettings(root, changes);
		changes.push({
			file: manifest,
			original: previousManifest,
			content: required(newDir, manifest),
		});

		applyChanges(root, changes);

		return changes.map(({ file }) => file);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
