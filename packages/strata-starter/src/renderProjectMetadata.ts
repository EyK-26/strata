import { capability, type CapabilityName } from '../../strata-cli/src/capabilities.ts';

import { BUN_TYPES_RANGE, SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

/**
 * Third-party packages a generated app may declare, each at the release it is tested with. The
 * manifest writes caret ranges, so a fresh install never picks up an untested major. Keep a
 * package the framework repository also installs equal to the version its `bun.lock` resolves.
 */
/** The version `strata install` adds too. */
function capabilityVersion(name: CapabilityName): string {
	return capability(name).dependency?.range.slice(1) ?? '';
}

const GENERATED_DEPENDENCY_VERSIONS = Object.freeze({
	typescript: '7.1.2',
	'qrcode.react': '4.2.0',
	react: '19.3.1',
	'react-dom': '19.3.1',
	'@types/react': '19.3.4',
	'@types/react-dom': '19.3.0',
	'@simplewebauthn/server': capabilityVersion('passkeys'),
	'@node-saml/node-saml': capabilityVersion('saml'),
});

function caret(name: keyof typeof GENERATED_DEPENDENCY_VERSIONS): string {
	return `^${GENERATED_DEPENDENCY_VERSIONS[name]}`;
}

function renderGitignore(): string {
	return `node_modules
.env
.env.*
!.env.example
/.strata/maintenance.json
/storage/*
!/storage/.gitkeep
dist
coverage
logs/
*.tsbuildinfo
`;
}

function renderPackageJson(
	projectName: string,
	options: {
		workspaceDependencies?: boolean;
		plan?: StarterFeaturePlan;
	} = {},
): string {
	// The framework packages ship together and stay on one major; see verify-package-versions.ts.
	const coreDeps: Record<string, string> = options.workspaceDependencies
		? {
				'@getstrata/bootstrap': 'workspace:*',
				'@getstrata/cli': 'workspace:*',
				'@getstrata/core': 'workspace:*',
			}
		: {
				'@getstrata/bootstrap': '^17.0.0',
				'@getstrata/cli': '^17.0.0',
				'@getstrata/core': '^17.0.0',
			};

	const devDependencies: Record<string, string> = {
		'@types/bun': BUN_TYPES_RANGE,
		typescript: caret('typescript'),
	};

	if (options.plan?.decisions.serverViews) {
		coreDeps.react = caret('react');
		coreDeps['react-dom'] = caret('react-dom');
		devDependencies['@types/react'] = caret('@types/react');
		devDependencies['@types/react-dom'] = caret('@types/react-dom');
	}

	if (options.plan?.decisions.htmlAuth) {
		coreDeps['qrcode.react'] = caret('qrcode.react');
	}

	if (options.plan?.layers.passkeys) {
		coreDeps['@simplewebauthn/server'] = caret('@simplewebauthn/server');
	}

	if (options.plan?.decisions.saml) {
		coreDeps['@node-saml/node-saml'] = caret('@node-saml/node-saml');
	}

	const scripts: Record<string, string> = {
		dev: 'strata dev',
		start: 'strata start',
		'db:migrate': 'strata migrate',
		'db:migrate:test': 'strata migrate --test',
		'db:seed:demo': 'bun run src/db/seed.ts',
		'db:fresh': 'strata migrate:fresh',
		'db:fresh:test': 'strata migrate:fresh --test',
		...(options.plan?.decisions.redisQueue ? { 'queue:work': 'strata queue:work' } : {}),
		'outbox:work': 'strata outbox:work',
		check: 'tsc --noEmit',
		test: 'bun test',
		format: 'bun fmt',
		'format:check': 'bun fmt --check',
	};

	return `${JSON.stringify(
		{
			name: projectName,
			version: '0.1.0',
			private: true,
			type: 'module',
			scripts,
			engines: { bun: `>=${SUPPORTED_BUN_VERSION}` },
			overrides: { 'bun-types': BUN_TYPES_RANGE },
			dependencies: coreDeps,
			devDependencies,
		},
		null,
		2,
	)}\n`;
}

export { GENERATED_DEPENDENCY_VERSIONS, renderGitignore, renderPackageJson };
