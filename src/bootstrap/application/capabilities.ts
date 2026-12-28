/** The sign-in and provisioning capabilities of `defineAuth`, and what each needs to work. */

import type { AccountCapabilityFlags } from '../auth/accounts';

import type { ApplicationAccounts } from './accountServices';

/** The variables each selected capability cannot work without; any one of a group satisfies it. */
const CAPABILITY_SETTINGS = [
	{ capability: 'github', groups: [['GITHUB_CLIENT_ID'], ['GITHUB_CLIENT_SECRET']] },
	{ capability: 'oidc', groups: [['OIDC_ISSUER'], ['OIDC_CLIENT_ID'], ['OIDC_CLIENT_SECRET']] },
	{
		capability: 'saml',
		groups: [
			['SAML_IDP_SSO_URL'],
			['SAML_IDP_CERT'],
			['SAML_SP_ENTITY_ID'],
			['SAML_ACS_URL'],
			['SAML_IDP_ISSUER'],
		],
	},
	{ capability: 'scim', groups: [['SCIM_WORKSPACE_TOKENS', 'SCIM_BEARER_TOKEN']] },
] as const;

type DefinedCapabilities = ApplicationAccounts['capabilities'];

/** The optional peer each of these capabilities loads at its first request. */
const CAPABILITY_PACKAGES = [
	{ capability: 'passkeys', name: '@simplewebauthn/server' },
	{ capability: 'saml', name: '@node-saml/node-saml' },
] as const;

/** Resolved the way the framework's own import of it resolves, without loading it. */
function installed(name: string): boolean {
	try {
		Bun.resolveSync(name, import.meta.dir);

		return true;
	} catch {
		return false;
	}
}

export function selectedCapabilities(
	env: Readonly<Record<string, string | undefined>>,
	capabilities: DefinedCapabilities,
): AccountCapabilityFlags | undefined {
	return typeof capabilities === 'function' ? capabilities(env) : capabilities;
}

/**
 * Everything a selected capability lacks: settings and packages, in one message. A boot that
 * serves HTTP and `checkEnvironment` refuse with it; command and worker boots run without.
 */
export function unmetCapabilities(
	env: Readonly<Record<string, string | undefined>>,
	defined: DefinedCapabilities,
): string | undefined {
	const capabilities = selectedCapabilities(env, defined);

	// A workspace map carries the single sign-on settings and is validated where it is read.
	const mapped = Boolean(env.ENTERPRISE_SSO_WORKSPACES?.trim());

	const missing = CAPABILITY_SETTINGS.filter(
		({ capability }) =>
			capabilities?.[capability] === true &&
			!(mapped && (capability === 'oidc' || capability === 'saml')),
	).flatMap(({ capability, groups }) => {
		const absent = groups
			.filter((names) => names.every((name) => !env[name]?.trim()))
			.map((names) => names.join(' or '));

		return absent.length > 0 ? [`  - ${capability}: set ${absent.join(', ')}`] : [];
	});

	const absent = CAPABILITY_PACKAGES.filter(
		({ capability, name }) => capabilities?.[capability] === true && !installed(name),
	).map(({ capability, name }) => `  - ${capability}: run bun add ${name}`);

	const problems = [
		...(missing.length
			? [
					`Capabilities selected in the auth configuration are missing settings:\n${missing.join('\n')}`,
				]
			: []),
		...(absent.length
			? [
					`Capabilities selected in the auth configuration need packages that are not installed:\n${absent.join('\n')}`,
				]
			: []),
	];

	return problems.length ? problems.join('\n') : undefined;
}
