/**
 * What each capability needs from an application. `bun strata install` applies one entry
 * to an existing application; create-strata renders the same entries into a new one.
 */

export type CapabilityName =
	'api-tokens' | 'passkeys' | 'github' | 'oidc' | 'saml' | 'scim' | 'billing' | 'webhooks';

/** The framework factory a migration file of the application calls. */
export interface CapabilityMigration {
	readonly suffix: string;
	readonly factory: string;
	readonly from: string;
}

export interface Capability {
	readonly name: CapabilityName;
	readonly summary: string;
	/** The optional package the capability loads, added with `bun add`. */
	readonly dependency?: { readonly name: string; readonly range: string };
	/** Lines of `.env.example`: comments, then the settings they describe. */
	readonly env: readonly string[];
	/** Settings without a working default, which the developer fills in. */
	readonly required: readonly string[];
	/** Its switch is a property of `defineApplication`; of `defineAuth` when absent. */
	readonly application?: boolean;
	/** The tables `bun strata install` adds a migration file for. */
	readonly migration?: CapabilityMigration;
	/** The property that switches it on; `guards` gains `item`. */
	readonly flag: { readonly property: string; readonly item?: string };
	/** It signs in through the browser, so it needs the React pages and cookie sessions. */
	readonly browser?: boolean;
	/** Settings of `defineAuth` it cannot run without. */
	readonly needs?: readonly string[];
}

/** Single sign-on state is signed with its own secret. */
const OAUTH_STATE = ['OAUTH_STATE_SECRET=dev-oauth-state-secret-change-me-please-32'];

const ENTERPRISE_SSO = [
	'# ENTERPRISE_SSO_REQUIRED=false',
	'# ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS=3600',
	'# ENTERPRISE_SSO_SESSION_REVISION=1',
	'# The settings above are workspace 1. ENTERPRISE_SSO_WORKSPACES, JSON keyed by workspace id,',
	'# configures any other workspace.',
];

export const CAPABILITIES: readonly Capability[] = [
	{
		name: 'api-tokens',
		summary: 'personal API tokens and the token guard',
		env: [
			'# HTTP Basic is opt-in and requires HTTPS.',
			'AUTH_BASIC_ENABLED=false',
			'# Production requires a token lifetime.',
			'API_TOKEN_DEFAULT_EXPIRY_DAYS=30',
		],
		required: [],
		flag: { property: 'guards', item: 'api' },
	},
	{
		name: 'passkeys',
		summary: 'sign-in with a passkey (WebAuthn)',
		dependency: { name: '@simplewebauthn/server', range: '^14.2.1' },
		env: [
			'# Passkeys sit beside authenticator codes, whose secrets this keyring encrypts.',
			'KMS_ENCRYPTION_KEYRING=',
		],
		required: [],
		flag: { property: 'passkeys' },
		needs: ['mfa', 'emailVerification'],
	},
	{
		name: 'github',
		summary: 'sign-in with GitHub',
		env: [
			'# The client id and secret are required to serve HTTP and for secrets:check.',
			'GITHUB_CLIENT_ID=',
			'GITHUB_CLIENT_SECRET=',
			'GITHUB_REDIRECT_URI=http://localhost:3000/auth/github/callback',
			...OAUTH_STATE,
		],
		required: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
		flag: { property: 'github' },
		browser: true,
	},
	{
		name: 'oidc',
		summary: 'sign-in with an OpenID Connect provider',
		env: [
			'# The browser uses an encrypted PKCE cookie named __Host-oidc_pkce in production.',
			'# Issuer, client id and secret are required to serve HTTP and for secrets:check.',
			"# The issuer is your identity provider's URL: there is no local default.",
			'OIDC_ISSUER=',
			'OIDC_CLIENT_ID=',
			'OIDC_CLIENT_SECRET=',
			'OIDC_REDIRECT_URI=http://localhost:3000/auth/oidc/callback',
			'# OIDC_ID_TOKEN_ALGORITHM=RS256',
			'# OIDC_TOKEN_AUTH_METHOD=client_secret_post',
			'# OIDC_EMAIL_CLAIM=email',
			'# OIDC_EMAIL_VERIFIED_CLAIM=email_verified',
			'# OIDC_TRUST_PROVIDER_EMAIL=false',
			'# OIDC_RP_INITIATED_LOGOUT=false',
			'# For a private development IdP: OIDC_ALLOW_PRIVATE=true',
			...ENTERPRISE_SSO,
			...OAUTH_STATE,
		],
		required: ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'],
		flag: { property: 'oidc' },
		browser: true,
	},
	{
		name: 'saml',
		summary: 'sign-in with a SAML provider',
		dependency: { name: '@node-saml/node-saml', range: '^5.2.0' },
		env: [
			'# The five connection settings are required to serve HTTP and for secrets:check.',
			'SAML_IDP_SSO_URL=',
			'SAML_IDP_CERT=',
			'SAML_SP_ENTITY_ID=',
			'SAML_ACS_URL=',
			'SAML_IDP_ISSUER=',
			'# SAML_WANT_ASSERTION_SIGNED=true',
			'# SAML_WANT_RESPONSE_SIGNED=true',
			'# SAML_DISABLE_REQUESTED_AUTHN_CONTEXT=false',
			'# SAML_SUBJECT_ATTRIBUTE=',
			'# SAML_EMAIL_ATTRIBUTE=',
			'# SAML_SP_PRIVATE_KEY=',
			'# SAML_SP_CERT=',
			...ENTERPRISE_SSO,
			...OAUTH_STATE,
		],
		required: [
			'SAML_IDP_SSO_URL',
			'SAML_IDP_CERT',
			'SAML_SP_ENTITY_ID',
			'SAML_ACS_URL',
			'SAML_IDP_ISSUER',
		],
		flag: { property: 'saml' },
		browser: true,
	},
	{
		name: 'scim',
		summary: 'account provisioning from Entra or Okta',
		env: [
			'SCIM_BEARER_TOKEN=dev-scim-token-change-me',
			'# Tenant-only credentials: remove SCIM_BEARER_TOKEN and set SCIM_TENANT_TOKENS.',
		],
		required: [],
		flag: { property: 'scim' },
		migration: {
			suffix: 'scim_schema',
			factory: 'createScimSchemaMigration',
			from: '@getstrata/bootstrap/auth/accountSchema',
		},
	},
	{
		name: 'billing',
		summary: 'Stripe subscription sync',
		env: [
			'# The signing secret of your Stripe webhook endpoint; the webhook answers 503 without it.',
			'STRIPE_WEBHOOK_SECRET=',
		],
		required: ['STRIPE_WEBHOOK_SECRET'],
		flag: { property: 'billing' },
		application: true,
		migration: {
			suffix: 'billing_schema',
			factory: 'createBillingSchemaMigration',
			from: '@getstrata/bootstrap/integrations/schema',
		},
	},
	{
		name: 'webhooks',
		summary: 'outbound webhooks with durable delivery',
		env: [
			'# Subscription signing secrets are encrypted with this keyring.',
			'KMS_ENCRYPTION_KEYRING=',
			'# Local webhook receivers: WEBHOOK_ALLOW_PRIVATE=true',
		],
		required: [],
		flag: { property: 'webhooks' },
		application: true,
		migration: {
			suffix: 'webhooks_schema',
			factory: 'createWebhooksSchemaMigration',
			from: '@getstrata/bootstrap/integrations/schema',
		},
	},
];

/** The migration file named `name` that calls a factory with `options`. */
export function renderCapabilityMigration(
	{ factory, from }: CapabilityMigration,
	name: string,
	options?: { readonly rls: boolean },
): string {
	// Expanded, as the application's format check wants a call that does not fit on one line.
	const argument = options ? `, {\n  rls: ${options.rls},\n}` : '';

	return `import { ${factory} } from "${from}";

export default ${factory}("${name}"${argument});
`;
}

export function capability(name: CapabilityName): Capability {
	const found = CAPABILITIES.find((entry) => entry.name === name);

	if (!found) {
		throw new Error(`Unknown capability: ${name}`);
	}

	return found;
}
