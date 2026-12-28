import { createHash, createHmac } from 'node:crypto';

import {
	isOidcIdTokenAlgorithm,
	isOidcTokenAuthMethod,
	oidcIdentityScope,
} from '#core/auth/oauth/oidcProvider';
import {
	isStableSamlSubject,
	readSamlEnvOptions,
	samlIdentityScope,
} from '#core/auth/saml/samlServiceProvider';
import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { assertSafeOutboundUrl } from '#core/security/safeUrl';

import { assertNoPlaceholderSecrets } from '../credentialPlaceholders';

import { enterpriseCallbackHost, type EnterpriseMechanism } from './enterpriseIdentity';

type Environment = Readonly<Record<string, string | undefined>>;

type SamlOptions = ReturnType<typeof readSamlEnvOptions>;

const maxSessionSeconds = 14 * 24 * 60 * 60;

export const enterpriseSessionEnvSchema = defineEnvSchema({
	ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS: { integer: true, minimum: 1, maximum: maxSessionSeconds },
	ENTERPRISE_SSO_SESSION_REVISION: { integer: true, minimum: 1 },
});

interface WorkspaceSettings {
	readonly required?: boolean;
	readonly sessionMaxAgeSeconds?: number;
	readonly sessionRevision?: number;
	readonly oidc?: Environment;
	readonly saml?: Environment;
}

const oidcKeys = [
	'OIDC_ISSUER',
	'OIDC_CLIENT_ID',
	'OIDC_CLIENT_SECRET',
	'OIDC_REDIRECT_URI',
	'OIDC_ID_TOKEN_ALGORITHM',
	'OIDC_TOKEN_AUTH_METHOD',
	'OIDC_EMAIL_CLAIM',
	'OIDC_EMAIL_VERIFIED_CLAIM',
	'OIDC_TRUST_PROVIDER_EMAIL',
	'OIDC_IDENTITY_NAMESPACE',
	'OIDC_ALLOW_PRIVATE',
	'OIDC_RP_INITIATED_LOGOUT',
];

/** The settings a SAML connection cannot do without. */
const samlRequiredKeys = [
	'SAML_IDP_SSO_URL',
	'SAML_IDP_CERT',
	'SAML_SP_ENTITY_ID',
	'SAML_ACS_URL',
	'SAML_IDP_ISSUER',
];

const samlKeys = [
	...samlRequiredKeys,
	'SAML_WANT_ASSERTION_SIGNED',
	'SAML_WANT_RESPONSE_SIGNED',
	'SAML_EMAIL_ATTRIBUTE',
	'SAML_SUBJECT_ATTRIBUTE',
	'SAML_IDENTITY_NAMESPACE',
	'SAML_SP_PRIVATE_KEY',
	'SAML_SP_CERT',
	'SAML_DISABLE_REQUESTED_AUTHN_CONTEXT',
];

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0;
}

function providerSettings(value: unknown, keys: readonly string[], label: string): Environment {
	if (!object(value)) {
		throw new TypeError(`${label} must be an object of provider settings.`);
	}

	const settings: Record<string, string> = {};

	for (const [key, entry] of Object.entries(value)) {
		if (!keys.includes(key) || typeof entry !== 'string') {
			throw new TypeError(
				`${label} must use supported provider environment keys with string values.`,
			);
		}

		settings[key] = entry;
	}

	return Object.freeze(settings);
}

/** Each workspace declares all its own provider settings. Credentials never inherit across workspaces. */
function readWorkspaceEnterpriseSettings(value: string | undefined) {
	const workspaces = new Map<number, WorkspaceSettings>();

	if (!value?.trim()) {
		return workspaces;
	}

	let parsed: unknown;

	try {
		parsed = JSON.parse(value);
	} catch {
		throw new TypeError('ENTERPRISE_SSO_WORKSPACES must be valid JSON.');
	}

	if (!object(parsed)) {
		throw new TypeError('ENTERPRISE_SSO_WORKSPACES must be an object keyed by workspace id.');
	}

	for (const [key, settings] of Object.entries(parsed)) {
		const workspaceId = Number(key);

		const label = `ENTERPRISE_SSO_WORKSPACES workspace ${positiveInteger(workspaceId) ? workspaceId : 'entry'}`;

		if (!positiveInteger(workspaceId) || String(workspaceId) !== key || !object(settings)) {
			throw new TypeError(`${label} must use a positive integer workspace id and an object.`);
		}

		for (const key of Object.keys(settings)) {
			if (!['oidc', 'saml', 'required', 'sessionMaxAgeSeconds', 'sessionRevision'].includes(key)) {
				throw new TypeError(`${label} has an unsupported setting.`);
			}
		}

		const { oidc, saml, required, sessionMaxAgeSeconds, sessionRevision } = settings;

		if (
			sessionRevision !== undefined &&
			(typeof sessionRevision !== 'number' || !positiveInteger(sessionRevision))
		) {
			throw new TypeError(`${label} sessionRevision must be a positive safe integer.`);
		}

		if (required !== undefined && typeof required !== 'boolean') {
			throw new TypeError(`${label} required must be a boolean.`);
		}

		if (
			sessionMaxAgeSeconds !== undefined &&
			(typeof sessionMaxAgeSeconds !== 'number' ||
				!positiveInteger(sessionMaxAgeSeconds) ||
				sessionMaxAgeSeconds > maxSessionSeconds)
		) {
			throw new TypeError(`${label} sessionMaxAgeSeconds must be between 1 and 1209600.`);
		}

		workspaces.set(
			workspaceId,
			Object.freeze({
				required,
				sessionRevision,
				sessionMaxAgeSeconds,
				...(oidc === undefined ? {} : { oidc: providerSettings(oidc, oidcKeys, `${label} OIDC`) }),
				...(saml === undefined ? {} : { saml: providerSettings(saml, samlKeys, `${label} SAML`) }),
			}),
		);
	}

	return workspaces;
}

function flag(env: Environment, key: string) {
	const value = env[key];

	if (value !== undefined && value !== '' && value !== 'true' && value !== 'false') {
		throw new TypeError(`${key} must be true or false.`);
	}

	return value === 'true';
}

function readOidcOptions(
	env: Environment | undefined,
	defaultRedirect: string,
	production: boolean,
) {
	const idTokenAlgorithm = env?.OIDC_ID_TOKEN_ALGORITHM?.trim() || 'RS256';

	const tokenAuthMethod = env?.OIDC_TOKEN_AUTH_METHOD?.trim() || 'client_secret_post';

	if (!isOidcIdTokenAlgorithm(idTokenAlgorithm)) {
		throw new TypeError('OIDC_ID_TOKEN_ALGORITHM must be RS256, PS256, or ES256.');
	}

	if (!isOidcTokenAuthMethod(tokenAuthMethod)) {
		throw new TypeError(
			'OIDC_TOKEN_AUTH_METHOD must be client_secret_post or client_secret_basic.',
		);
	}

	return Object.freeze({
		issuer: env?.OIDC_ISSUER?.trim() ?? '',
		clientId: env?.OIDC_CLIENT_ID?.trim() ?? '',
		clientSecret: env?.OIDC_CLIENT_SECRET?.trim() ?? '',
		redirectUri: env?.OIDC_REDIRECT_URI?.trim() || defaultRedirect,
		idTokenAlgorithm,
		tokenAuthMethod,
		emailClaim: env?.OIDC_EMAIL_CLAIM?.trim() || undefined,
		emailVerifiedClaim: env?.OIDC_EMAIL_VERIFIED_CLAIM?.trim() || undefined,
		trustProviderEmail: Boolean(env && flag(env, 'OIDC_TRUST_PROVIDER_EMAIL')),
		identityNamespace: env?.OIDC_IDENTITY_NAMESPACE?.trim() || undefined,
		rpInitiatedLogout: Boolean(env && flag(env, 'OIDC_RP_INITIATED_LOGOUT')),
		networkPolicy: Object.freeze({
			production,
			allowPrivate: Boolean(env && flag(env, 'OIDC_ALLOW_PRIVATE')),
		}),
	});
}

function validateWorkspaceProviderUrl(
	raw: string,
	label: string,
	production: boolean,
	issuer: boolean,
) {
	try {
		const url = assertSafeOutboundUrl(raw, {
			production,
			allowHttp: !production,
			allowPrivate: !production,
		});

		if (url.hash || (issuer && url.search)) {
			throw new TypeError();
		}
	} catch {
		throw new TypeError(`${label} must be a valid provider URL under the current network policy.`);
	}
}

type OidcOptions = ReturnType<typeof readOidcOptions>;

export interface Connection<T> {
	readonly host: string;
	readonly identityScope: string;
	readonly sessionScope: string;
	readonly sessionMaxAgeSeconds: number;
	readonly options: T;
	readonly stateOptions: { readonly secret: string; readonly production: boolean };
}

export interface EnterpriseConnections {
	readonly required: boolean;
	readonly oidc?: Connection<OidcOptions>;
	readonly saml?: Connection<SamlOptions>;
}

function requestHost(request: Request) {
	const forwarded =
		currentRequestMeta().forwardedHostTrusted === true
			? request.headers.get('x-forwarded-host')
			: null;

	return (forwarded ?? request.headers.get('host') ?? new URL(request.url).host).toLowerCase();
}

export function createEnterpriseConfig(
	env: Environment,
	features: { readonly oidc?: boolean; readonly saml?: boolean },
	appUrl: string,
	oauth: { readonly secret: string; readonly production: boolean },
	production: boolean,
	workspaces: boolean,
	deferMissing = false,
) {
	const oidcEnabled = features.oidc === true;

	const mapped = Boolean(env.ENTERPRISE_SSO_WORKSPACES?.trim());

	// The flat OIDC_* and SAML_* settings are workspace 1. Beside a map, they are read when set.
	const flatSaml = !mapped || samlRequiredKeys.some((key) => env[key]?.trim());

	const unconfigured = deferMissing && !mapped && samlRequiredKeys.some((key) => !env[key]?.trim());

	const readSaml = features.saml && !unconfigured ? readSamlEnvOptions : undefined;

	const settings = readWorkspaceEnterpriseSettings(env.ENTERPRISE_SSO_WORKSPACES);

	// The policy holds in every boot: routes served from a command boot refuse passwords too.
	const required = flag(env, 'ENTERPRISE_SSO_REQUIRED');

	const {
		ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS: sessionMaxAgeSeconds,
		ENTERPRISE_SSO_SESSION_REVISION: sessionRevision,
	} = resolveEnv(enterpriseSessionEnvSchema, env);

	const oidc = readOidcOptions(
		features.oidc ? env : undefined,
		`${appUrl}/auth/oidc/callback`,
		production,
	);

	const saml = readSaml && flatSaml ? Object.freeze(readSaml(env)) : undefined;

	const oidcCredentials = [oidc.issuer, oidc.clientId, oidc.clientSecret];

	// Alone, a partial connection is a missing setting; beside a map it is a mistake to report.
	const flatOidc =
		oidcEnabled && (mapped ? oidcCredentials.some(Boolean) : oidcCredentials.every(Boolean));

	const flatSession = sessionRevision !== undefined || sessionMaxAgeSeconds !== undefined;

	if (flatOidc || saml || required || (mapped && flatSession)) {
		if (settings.has(1)) {
			throw new TypeError(
				'Workspace 1 is configured by both ENTERPRISE_SSO_WORKSPACES and the OIDC_*, SAML_* or ENTERPRISE_SSO_* settings; use one.',
			);
		}

		if (mapped && flatSession && !flatOidc && !saml) {
			throw new TypeError(
				'ENTERPRISE_SSO_SESSION_* apply to workspace 1, which has no OIDC_* or SAML_* connection; set sessionRevision and sessionMaxAgeSeconds per workspace in ENTERPRISE_SSO_WORKSPACES.',
			);
		}

		settings.set(1, {
			required,
			sessionMaxAgeSeconds,
			sessionRevision,
			oidc: flatOidc ? env : undefined,
			saml: saml ? env : undefined,
		});
	}

	// Only a selected provider's missing settings may be deferred, never what signing in requires.
	const deferred =
		deferMissing &&
		!mapped &&
		((oidcEnabled && !flatOidc) || (features.saml === true && !readSaml));

	const connectionsByWorkspace = new Map<number, EnterpriseConnections>();

	const hosts = new Map<string, number>();

	function connection<T>(
		workspaceId: number,
		mechanism: EnterpriseMechanism,
		callback: string,
		identityScope: string,
		options: T,
		sessionMaxAgeSeconds = maxSessionSeconds,
	): Connection<T> {
		const host = enterpriseCallbackHost(callback, production);

		const hostname = new URL(callback).hostname.replace(/\.$/u, '');

		const previous = hosts.get(hostname);

		if (mapped && previous !== undefined && previous !== workspaceId) {
			throw new TypeError('Enterprise callback hostnames must belong to a single workspace.');
		}

		hosts.set(hostname, workspaceId);

		// Do not rotate the external identity binding when invalidating browser sessions.
		const revision = settings.get(workspaceId)?.sessionRevision;

		const scope = JSON.stringify([
			workspaceId,
			mechanism,
			callback,
			identityScope,
			...(revision === undefined && sessionMaxAgeSeconds === maxSessionSeconds
				? []
				: [sessionMaxAgeSeconds, revision]),
		]);

		const sessionScope = createHash('sha256').update(scope).digest('hex');

		const stateOptions = Object.freeze({
			...oauth,
			secret: oauth.secret.trim()
				? createHmac('sha256', oauth.secret).update(`enterprise-state:${scope}`).digest('base64url')
				: '',
		});

		return Object.freeze({
			host,
			identityScope,
			sessionScope,
			sessionMaxAgeSeconds,
			options,
			stateOptions,
		});
	}

	for (const [workspaceId, settingsForWorkspace] of settings) {
		const { oidc: oidcEnv, saml: samlEnv, sessionMaxAgeSeconds } = settingsForWorkspace;

		if (!workspaces && workspaceId !== 1) {
			throw new TypeError(
				'Additional enterprise SSO workspaces need an application with workspaces.',
			);
		}

		const oidcOptions =
			oidcEnabled && oidcEnv
				? oidcEnv === env
					? oidc
					: readOidcOptions(oidcEnv, '', production)
				: undefined;

		const samlOptions =
			readSaml && samlEnv ? (samlEnv === env ? saml : Object.freeze(readSaml(samlEnv))) : undefined;

		if (
			oidcOptions &&
			(!oidcOptions.issuer ||
				!oidcOptions.clientId ||
				!oidcOptions.clientSecret ||
				!oidcOptions.redirectUri)
		) {
			throw new TypeError(
				`Workspace ${workspaceId} OIDC requires issuer, client id, client secret, and redirect URI.`,
			);
		}

		if (oidcOptions && oidcEnv && oidcEnv !== env) {
			validateWorkspaceProviderUrl(oidcOptions.issuer, 'OIDC_ISSUER', production, true);

			if (production) {
				assertNoPlaceholderSecrets(oidcEnv);
			}
		}

		if (samlOptions && samlEnv && samlEnv !== env) {
			validateWorkspaceProviderUrl(samlOptions.idpSsoUrl, 'SAML_IDP_SSO_URL', production, false);

			if (production) {
				assertNoPlaceholderSecrets(samlEnv);
			}
		}

		if (
			samlOptions?.wantAssertionsSigned === false &&
			samlOptions.wantAuthnResponseSigned === false
		) {
			throw new TypeError('SAML requires an assertion signature, a response signature, or both.');
		}

		if (samlOptions && Boolean(samlOptions.spPrivateKey) !== Boolean(samlOptions.spCertificate)) {
			throw new TypeError('Configure both the SAML SP signing key and its public certificate.');
		}

		if (settingsForWorkspace.required && !oidcOptions && !samlOptions && !deferred) {
			throw new TypeError(
				`Workspace ${workspaceId} requires at least one enabled enterprise SSO connection.`,
			);
		}

		connectionsByWorkspace.set(
			workspaceId,
			Object.freeze({
				required: settingsForWorkspace.required === true,
				oidc: oidcOptions
					? connection(
							workspaceId,
							'oidc',
							oidcOptions.redirectUri,
							oidcIdentityScope(oidcOptions),
							oidcOptions,
							sessionMaxAgeSeconds,
						)
					: undefined,
				saml: samlOptions
					? connection(
							workspaceId,
							'saml',
							samlOptions.acsUrl,
							samlIdentityScope(samlOptions),
							samlOptions,
							sessionMaxAgeSeconds,
						)
					: undefined,
			}),
		);
	}

	// As for SAML: a selected provider that no workspace maps would answer nobody.
	if (
		mapped &&
		oidcEnabled &&
		![...connectionsByWorkspace.values()].some((workspace) => workspace.oidc)
	) {
		throw new TypeError('OIDC sign-in requires an enabled workspace OIDC connection.');
	}

	if (readSaml && ![...connectionsByWorkspace.values()].some((workspace) => workspace.saml)) {
		throw new TypeError('SAML sign-in requires an enabled workspace SAML connection.');
	}

	function selectedConnection<M extends EnterpriseMechanism>(
		request: Request,
		workspaceId: number,
		mechanism: M,
	): EnterpriseConnections[M] {
		const selected = connectionsByWorkspace.get(workspaceId)?.[mechanism];

		return selected?.host === requestHost(request) ? selected : undefined;
	}

	return {
		oidc,
		saml,
		samlEnabled: Boolean(readSaml),
		enterpriseSsoRequired: (workspaceId: number) =>
			connectionsByWorkspace.get(workspaceId)?.required === true,
		/** What linking an identity needs of a workspace's connection; undefined without one. */
		enterpriseLinkTarget(workspaceId: number, mechanism: EnterpriseMechanism) {
			const connections = connectionsByWorkspace.get(workspaceId);

			const scope = connections?.[mechanism]?.identityScope;

			return scope === undefined
				? undefined
				: {
						identityScope: scope,
						/** Whether sign-in could ever present this subject. */
						acceptsSubject: (subject: string) =>
							mechanism === 'oidc' ||
							isStableSamlSubject(subject, connections?.saml?.options.subjectAttribute),
					};
		},
		enterpriseConnection: selectedConnection,
		enterpriseLoginAllowed: (
			request: Request,
			workspaceId: number,
			mechanism: EnterpriseMechanism,
		) => Boolean(selectedConnection(request, workspaceId, mechanism)),
		enterpriseSession(request: Request, workspaceId: number, scope: string) {
			const oidc = selectedConnection(request, workspaceId, 'oidc');

			if (oidc?.sessionScope === scope) {
				return { mechanism: 'oidc' as const, connection: oidc };
			}

			const saml = selectedConnection(request, workspaceId, 'saml');

			return saml?.sessionScope === scope
				? { mechanism: 'saml' as const, connection: saml }
				: undefined;
		},
	};
}
