import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { compileStarterFeatures } from './featurePlan.ts';
import { layersFromFlags, parseCreateStrataArgs } from './parseArgs.ts';
import type { StarterLayers } from './types.ts';
import { MAINTAINED_BASELINE, majorOf, releaseOf } from './version.ts';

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
		readFileSync(join(root, 'strata.layers.json'), 'utf8'),
	);

	const inventory: { starter?: string; version?: number } = JSON.parse(
		readFileSync(join(root, '.strata/generator.json'), 'utf8'),
	);

	if (
		manifest?.generatedBy !== 'create-strata' ||
		typeof manifest.name !== 'string' ||
		!manifest.layers
	) {
		throw new Error('Expected generation choices in strata.layers.json.');
	}

	const sourceVersion = releaseOf(inventory?.starter);

	if (inventory?.version !== 1 || !sourceVersion || sourceVersion !== inventory.starter) {
		throw new Error('Expected a stable starter version in .strata/generator.json.');
	}

	const prototype = majorOf(sourceVersion) < MAINTAINED_BASELINE;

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

	return { projectName: manifest.name, sourceVersion, flags, prototype };
}

export { readUpgradePlan };
