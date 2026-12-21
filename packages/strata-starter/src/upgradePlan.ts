import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { compileStarterFeatures } from './featurePlan.ts';
import { parseInventory, readStarterFile, required } from './installCapability.ts';
import { layersFromFlags, parseCreateStrataArgs } from './parseArgs.ts';
import type { StarterLayers } from './types.ts';
import { inventoryGuidance, MAINTAINED_BASELINE, majorOf, releaseOf } from './version.ts';

const extraFlags = [
	['scim', 'scim'],
	['metrics', 'metrics'],
	['oauthGithub', 'oauth-github'],
	['oidc', 'oidc'],
	['saml', 'saml'],
	['billing', 'billing'],
	['webhooks', 'webhooks'],
] as const;

function readUpgradePlan(root: string) {
	const manifest: { generatedBy?: string; name?: string; layers?: StarterLayers } = JSON.parse(
		required(root, 'strata.layers.json'),
	);

	const source = required(root, '.strata/generator.json');

	const inventory: { starter?: string; version?: number; adoptedStarter?: string } =
		JSON.parse(source);

	if (
		manifest?.generatedBy !== 'create-strata' ||
		typeof manifest.name !== 'string' ||
		!manifest.layers
	) {
		throw new Error('Expected generation choices in strata.layers.json.');
	}

	const sourceVersion = releaseOf(inventory?.starter);

	if (inventory?.version !== 1 || !sourceVersion || sourceVersion !== inventory.starter) {
		throw new Error(
			`Expected a stable starter version in .strata/generator.json. ${inventoryGuidance}`,
		);
	}

	const prototype = majorOf(sourceVersion) < MAINTAINED_BASELINE;

	const adoptedStarter =
		inventory.adoptedStarter === undefined ? undefined : parseInventory(source).adoptedStarter;

	const recorded = manifest.layers;

	const { layers, services } = compileStarterFeatures(
		prototype
			? {
					...recorded,
					extras: { ...recorded.extras, mfa: true, emailVerification: true },
				}
			: recorded,
	);

	const flags = [
		'--yes',
		`--frontend=${layers.frontend}`,
		`--tenancy=${layers.tenancy}`,
		`--cache=${layers.cache}`,
		`--queue=${layers.queue}`,
		`--mail=${layers.mail}`,
		layers.registration ? '--registration' : '--no-registration',
		services.docker.length ? `--docker-services=${services.docker.join(',')}` : '--no-docker',
	];

	if (layers.auth === 'cookie-token') {
		flags.push('--api-tokens');
	}

	if (layers.passkeys) {
		flags.push('--passkeys');
	}

	if (layers.ci) {
		flags.push(`--ci=${layers.ci}`);
	}

	for (const [extra, flag] of extraFlags) {
		flags.push(`--${layers.extras[extra] ? '' : 'no-'}${flag}`);
	}

	const recreated = compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(flags)));

	if (!isDeepStrictEqual(recreated.layers, layers)) {
		throw new Error('The recorded layer combination cannot be reproduced with this starter.');
	}

	return { projectName: manifest.name, sourceVersion, adoptedStarter, flags, prototype, layers };
}

/** Compare a fresh target tree. Only paths from our own render may be opened. */
function compareStarter(root: string, render: (targetDir: string) => void) {
	const inventory = '.strata/generator.json';

	const previous = parseInventory(required(root, inventory));

	const scratch = mkdtempSync(join(tmpdir(), 'strata-compare-'));

	try {
		const dir = join(scratch, 'reference');

		render(dir);
		const target = new Set(parseInventory(required(dir, inventory)).emittedArtifacts);

		const changes: string[] = [];

		for (const file of target) {
			if (file === inventory || file === '.env') {
				continue;
			}

			const current = readStarterFile(root, file);

			if (current === undefined) {
				changes.push('missing ' + file);
			} else if (current !== required(dir, file)) {
				changes.push('changed ' + file);
			}
		}

		// Never use a previous inventory entry as a filesystem path.
		for (const file of new Set(previous.emittedArtifacts)) {
			if (!target.has(file) && file !== '.env') {
				changes.push('previous only ' + JSON.stringify(file));
			}
		}

		return changes.sort();
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export { readUpgradePlan, compareStarter };
