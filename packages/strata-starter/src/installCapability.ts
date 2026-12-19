import {
	chmodSync,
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
import { majorOf, STARTER_VERSION } from './version.ts';

const inventory = '.strata/generator.json';

const manifest = 'strata.layers.json';

const migrations = 'src/db/migrations';

type Render = (options: GenerateOptions) => StarterFeaturePlan;

interface Change {
	file: string;
	original?: string;
	content: string;
}

function read(root: string, file: string) {
	let path = root;

	const parts = file.split('/');

	for (const [index, part] of parts.entries()) {
		if (!part || part === '.' || part === '..' || part.includes('\\')) {
			throw new Error(`Invalid starter path: ${file}`);
		}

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

function required(root: string, file: string): string {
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

function parseInventory(source: string) {
	const data: { version: number; starter?: string; formatter?: 'bun'; emittedArtifacts: string[] } =
		JSON.parse(source);

	if (
		data.version !== 1 ||
		(data.starter !== undefined && !/^\d+\.\d+\.\d+$/.test(data.starter)) ||
		(data.formatter !== undefined && data.formatter !== 'bun') ||
		!Array.isArray(data.emittedArtifacts) ||
		!data.emittedArtifacts.every((item) => typeof item === 'string')
	) {
		throw new Error('Unsupported generator inventory.');
	}

	return data;
}

/** Recreate release-specific bytes without accepting edits elsewhere in an owned file. */
function recordedTemplate(file: string, text: string, version: string): string {
	if (file === 'README.md') {
		return text.replace(`\`create-strata\` ${STARTER_VERSION}.`, `\`create-strata\` ${version}.`);
	}

	if (file === 'package.json') {
		return text.replace(
			/("@getstrata\/(?:core|bootstrap|cli)": "\^)\d+\.\d+\.\d+"/g,
			`$1${version}"`,
		);
	}

	return text;
}

/** The first 9.0 templates used a plain suffix. Preserve those existing local settings. */
function originalTestNames(template: string): string {
	const name = /^DATABASE_URL=.*\/([a-z0-9_]+)$/m.exec(template)?.[1];

	return template.replace(/^(TEST_\w*DATABASE_URL=.*\/)\w+$/gm, `$1${name?.slice(0, 58)}_test`);
}

function changesFor(
	root: string,
	command: string,
	oldDir: string,
	newDir: string,
	before: StarterFeaturePlan,
	after: StarterFeaturePlan,
): Change[] {
	const changes: Change[] = [];

	const previous = required(root, inventory);

	const { starter, formatter, emittedArtifacts } = parseInventory(previous);

	const owned = new Set(emittedArtifacts);

	// Never change an existing migration, even when it still matches the template.
	required(root, `${migrations}/0001_starter_schema.ts`);
	required(root, `${migrations}/0008_auth_credential_indexes.ts`);
	const migration = renderCapabilityMigration(before, after);

	let migrationFile: string | undefined;

	if (migration) {
		const name = migrationName(root, command);

		migrationFile = `${migrations}/${name}.ts`;

		writeFileSync(join(newDir, migrationFile), migration(name), { flag: 'wx' });
		owned.add(migrationFile);
	}

	// Reproduce the CLI's exact bytes without ever formatting application files in place.
	if (formatter) {
		formatGeneratedTree(oldDir);
		formatGeneratedTree(newDir);
	}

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

		const template = read(oldDir, file);

		const version = starter ?? STARTER_VERSION;

		let expected = template === undefined ? undefined : recordedTemplate(file, template, version);

		let content = recordedTemplate(file, required(newDir, file), version);

		if (expected === content) {
			continue;
		}

		const original = read(root, file);

		if (
			file === '.env.example' &&
			expected &&
			original !== expected &&
			original === originalTestNames(expected)
		) {
			expected = original;
			content = originalTestNames(content);
		}

		if (original !== expected || (expected !== undefined && !owned.has(file))) {
			throw new Error(`Cannot update ${file}. Resolve local changes before installing.`);
		}

		changes.push({ file, original, content });
		owned.add(file);
	}

	if (migrationFile) {
		changes.push({ file: migrationFile, content: required(newDir, migrationFile) });
	}

	const updated = JSON.stringify(
		{ version: 1, starter, formatter, emittedArtifacts: [...owned].sort() },
		null,
		2,
	);

	if (previous !== `${updated}\n`) {
		changes.push({ file: inventory, original: previous, content: `${updated}\n` });
	}

	changes.push({
		file: manifest,
		original: required(oldDir, manifest),
		content: required(newDir, manifest),
	});

	return changes;
}

export function applyChanges(root: string, changes: Change[], move = renameSync) {
	const staging = mkdtempSync(join(root, '.strata/install-'));

	const completed: Change[] = [];

	const created: string[] = [];

	let clean = true;

	try {
		for (const [index, change] of changes.entries()) {
			if (read(root, change.file) !== change.original) {
				throw new Error(`Local changes in ${change.file}.`);
			}

			const target = join(root, change.file);

			const mode = change.original === undefined ? 0o644 : lstatSync(target).mode & 0o777;

			writeFileSync(join(staging, String(index)), change.content, { flag: 'wx', mode });
			// The umask applies to `mode` on create; generated files get the stated mode.
			chmodSync(join(staging, String(index)), mode);
		}

		for (const [index, change] of changes.entries()) {
			const target = join(root, change.file);

			if (read(root, change.file) !== change.original) {
				throw new Error(`Concurrent change in ${change.file}.`);
			}

			const first = mkdirSync(dirname(target), { recursive: true });

			if (first) {
				for (let path = dirname(target); ; path = dirname(path)) {
					created.push(path);
					chmodSync(path, 0o755);

					if (!relative(first, path)) {
						break;
					}
				}
			}

			if (change.original !== undefined) {
				move(target, join(staging, `${index}.old`));
			}

			completed.push(change);
			move(join(staging, String(index)), target);
		}
	} catch (error) {
		try {
			for (const [index, change] of Array.from(completed.entries()).reverse()) {
				const target = join(root, change.file);

				if (change.original === undefined) {
					rmSync(target, { force: true });
				} else {
					move(join(staging, `${index}.old`), target);
				}
			}

			for (const path of created) {
				rmdirSync(path);
			}
		} catch (rollback) {
			clean = false;
			throw new AggregateError([error, rollback], `Restore saved files from ${staging}.`);
		}

		throw error;
	} finally {
		if (clean) {
			rmSync(staging, { recursive: true, force: true });
		}
	}
}

/**
 * An installer renders this release's templates and compares them with the app's files, so it
 * only works on an app from the same major. Apps generated before the version was recorded
 * are matched by their @getstrata/core range.
 */
function assertSameMajor(root: string, command: string): void {
	const recorded = parseInventory(required(root, inventory)).starter;

	const dependencies: { dependencies?: Record<string, string> } = JSON.parse(
		required(root, 'package.json'),
	);

	const major = majorOf(recorded) ?? majorOf(dependencies.dependencies?.['@getstrata/core']);

	const current = majorOf(STARTER_VERSION);

	if (major === current) {
		return;
	}

	throw new Error(
		major === undefined
			? `Cannot tell which create-strata release generated this app. Run the installer from the release whose major matches @getstrata/core in package.json, for example bunx create-strata@<major> ${command}.`
			: `This app was generated by create-strata ${major}.x and this is ${STARTER_VERSION}. Run bunx create-strata@${major} ${command}.`,
	);
}

/** Stage the local secrets in the same private transaction as the capability manifest. */
function stageSettings(root: string, changes: Change[]): void {
	const example = changes.find((change) => change.file === '.env.example');

	const original = read(root, '.env');

	if (!example || original === undefined) {
		return;
	}

	const before = settingKeys(example.original ?? '');

	const introduced = new Set([...settingKeys(example.content)].filter((key) => !before.has(key)));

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
	updateEnvironment = false,
): string[] {
	const data: { generatedBy: string; name: string; layers: StarterLayers } = JSON.parse(
		required(root, manifest),
	);

	if (data.generatedBy !== 'create-strata' || typeof data.name !== 'string') {
		throw new Error('Run the installer in a generated Strata project.');
	}

	assertSameMajor(root, command);
	const current = compileStarterFeatures(data.layers);

	const layers = enable(command, current.layers);

	if (!layers) {
		return [];
	}

	compileStarterFeatures(layers);
	required(root, inventory);
	const scratch = mkdtempSync(join(tmpdir(), 'strata-capability-'));

	try {
		const oldDir = join(scratch, 'before');

		const newDir = join(scratch, 'after');

		const base = { projectName: data.name, templateRoot };

		const before = render({ ...base, layers: current.layers, targetDir: oldDir });

		const after = render({ ...base, layers, targetDir: newDir });

		const changes = changesFor(root, command, oldDir, newDir, before, after);

		if (updateEnvironment) {
			stageSettings(root, changes);
		}

		applyChanges(root, changes);

		return changes.map(({ file }) => file);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
