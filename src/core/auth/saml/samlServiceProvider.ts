import { missingOptionalPeer } from '../../runtime/optionalPeer';
import { timingSafeCompareString } from '../../security/timingSafeCompare';
import { IdentityProviderError, type IdentityProviderReason } from '../identityProviderError';
import type { OAuthProfile } from '../oauth/types';

import {
	createSqlSamlAssertionReplayStore,
	REPLAY_RETENTION_MS,
	type SamlAssertionReplayStore,
} from './samlAssertionReplay';
import {
	createSqlSamlRequestCache,
	SAML_REQUEST_TTL_MS,
	type SamlRequestCache,
} from './samlRequestStore';

interface SamlServiceProviderConfig {
	idpSsoUrl: string;
	idpCert: string;
	spEntityId: string;
	acsUrl: string;
	idpIssuer: string;
	wantAssertionsSigned?: boolean;
	wantAuthnResponseSigned?: boolean;
	disableRequestedAuthnContext?: boolean;
	emailAttribute?: string;
	subjectAttribute?: string;
	/** Explicit operator-defined generation of the identity namespace. */
	identityNamespace?: string;
	spPrivateKey?: string;
	spCertificate?: string;
}

interface SamlServiceProviderOptions extends SamlServiceProviderConfig {
	readonly replayStore: SamlAssertionReplayStore;
	/** Shared between instances when authorization and the callback can reach different ones. */
	readonly requestCache: SamlRequestCache;
	/** Per-provider optional dependency loader; never shared with other applications. */
	readonly loadNodeSaml?: () => Promise<NodeSamlModule>;
}

interface VerifiedSamlAssertion {
	Assertion?: {
		$?: { ID?: string };
		Subject?: Array<{
			SubjectConfirmation?: Array<{
				$?: { Method?: string };
				SubjectConfirmationData?: Array<{
					$?: { Recipient?: string; NotBefore?: string; NotOnOrAfter?: string };
				}>;
			}>;
		}>;
	};
}

const EMAIL_NAME_ID = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

const TRANSIENT_NAME_ID = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient';

const CLOCK_SKEW_MS = 5000;

interface NodeSamlProfile {
	ID?: string;
	nameID?: string;
	nameIDFormat?: string;
	nameQualifier?: string;
	spNameQualifier?: string;
	attributes?: Record<string, unknown>;
	email?: string;
	name?: string;
	issuer?: string;
	sessionIndex?: string | string[];
	getAssertion?: () => VerifiedSamlAssertion;
	getSamlResponseXml?: () => string;
	[key: string]: unknown;
}

function readProfileAttribute(profile: NodeSamlProfile, name: string): unknown {
	return profile.attributes && Object.hasOwn(profile.attributes, name)
		? profile.attributes[name]
		: undefined;
}

function readAssertionId(profile: NodeSamlProfile): string {
	if (typeof profile.ID === 'string' && profile.ID.trim()) {
		return profile.ID.trim();
	}

	const parsed = typeof profile.getAssertion === 'function' ? profile.getAssertion() : null;

	const assertionId = parsed?.Assertion?.$?.ID;

	return typeof assertionId === 'string' ? assertionId.trim() : '';
}

/** Read only the signature-verified assertion exposed by node-saml. */
function assertBearerRecipient(profile: NodeSamlProfile, acsUrl: string): void {
	const subjects = profile.getAssertion?.()?.Assertion?.Subject;

	const confirmations =
		Array.isArray(subjects) && subjects.length === 1 ? subjects[0]?.SubjectConfirmation : undefined;

	const now = Date.now();

	let matches = false;

	// Check all matching bearer confirmations. A second, longer grant must
	// never become usable after the first confirmation's replay record expires.
	for (const confirmation of Array.isArray(confirmations) ? confirmations : []) {
		if (confirmation?.$?.Method !== 'urn:oasis:names:tc:SAML:2.0:cm:bearer') {
			continue;
		}

		const data = confirmation.SubjectConfirmationData;

		if (!Array.isArray(data) || data.length !== 1) {
			continue;
		}

		const attributes = data[0]?.$;

		if (
			attributes?.Recipient !== acsUrl ||
			attributes.NotBefore !== undefined ||
			typeof attributes.NotOnOrAfter !== 'string'
		) {
			continue;
		}

		const expires = Date.parse(attributes.NotOnOrAfter) + CLOCK_SKEW_MS;

		if (expires > now + REPLAY_RETENTION_MS) {
			throw new IdentityProviderError(
				'provider-claims',
				'SAML assertion bearer recipient validity exceeds replay retention.',
			);
		}

		if (expires > now) {
			matches = true;
		}
	}

	if (!matches) {
		throw new IdentityProviderError(
			'provider-claims',
			'SAML assertion bearer recipient is invalid.',
		);
	}
}

/** The slice of @xmldom/xmldom the destination check uses. */
interface XmlDomModule {
	readonly DOMParser: new (options: { onError: () => never }) => {
		parseFromString(
			xml: string,
			mimeType: string,
		): {
			doctype: unknown;
			documentElement: {
				localName: string;
				namespaceURI: string;
				getAttribute(name: string): string | null;
			} | null;
		};
	};
}

/** Envelope metadata is additional admission policy, never signature verification. */
async function assertResponseDestination(profile: NodeSamlProfile, acsUrl: string): Promise<void> {
	const xml = profile.getSamlResponseXml?.();

	const invalid = () =>
		new IdentityProviderError('provider-claims', 'SAML response destination is invalid.');

	if (typeof xml !== 'string' || !xml.trim()) {
		throw invalid();
	}

	// Keep the parser's ambient browser DOM declarations out of Bun's public type graph.
	const parserModule = '@xmldom/xmldom';

	// A non-literal specifier imports as `any`; this annotation is the module's contract here.
	const { DOMParser }: XmlDomModule = await import(parserModule);

	const parser = new DOMParser({
		onError: () => {
			throw invalid();
		},
	});

	let document: ReturnType<typeof parser.parseFromString>;

	try {
		document = parser.parseFromString(xml, 'application/xml');
	} catch {
		throw invalid();
	}

	const response = document.documentElement;

	if (
		document.doctype ||
		response?.localName !== 'Response' ||
		response.namespaceURI !== 'urn:oasis:names:tc:SAML:2.0:protocol' ||
		response.getAttribute('Destination') !== acsUrl
	) {
		throw invalid();
	}
}

/** node-saml says why it refused in the message alone, which is read here and nowhere else. */
const LIBRARY_REFUSALS: readonly (readonly [RegExp, IdentityProviderReason])[] = [
	[/^(Subject)?InResponseTo\b/u, 'request-correlation'],
	[/^(Unknown|Missing|Expected one) SAML issuer\b/u, 'provider-claims'],
	[/^SAML assertion (expired|not yet valid|audience|has no Audience|Audience)/u, 'provider-claims'],
	// What the library says of a bearer confirmation that has expired or names another recipient.
	[/^No valid subject confirmation\b/u, 'provider-claims'],
	// The XML signature library names the part of a signature it could not use. Last, because the
	// messages above quote addresses, which can hold any word.
	[/signature|Digest(Method|Value)\b/iu, 'provider-signature'],
];

function libraryRefusal(error: unknown): unknown {
	if (!(error instanceof Error)) {
		return error;
	}

	const found = LIBRARY_REFUSALS.find(([pattern]) => pattern.test(error.message));

	return found ? new IdentityProviderError(found[1], error.message, { cause: error }) : error;
}

type NodeSamlClient = {
	getAuthorizeUrlAsync(
		relayState: string,
		host: string | undefined,
		options: object,
	): Promise<string>;
	validatePostResponseAsync(container: Record<string, string>): Promise<{
		profile: NodeSamlProfile | null;
		loggedOut: boolean;
	}>;
	generateServiceProviderMetadata?(decryptionCert: null, signingCert: string | null): string;
};

function requireSamlOption(value: string | undefined, name: string): string {
	const trimmed = value?.trim() ?? '';

	if (!trimmed) {
		throw new Error(`${name} is required.`);
	}

	return trimmed;
}

function samlBoolean(value: string | undefined, name: string, fallback: boolean): boolean {
	if (value === undefined || value === '') {
		return fallback;
	}

	if (value !== 'false' && value !== 'true') {
		throw new TypeError(`${name} must be true or false.`);
	}

	return value === 'true';
}

function readSamlEnvOptions(
	env: Readonly<Record<string, string | undefined>>,
): SamlServiceProviderConfig {
	const idpSsoUrl = env.SAML_IDP_SSO_URL?.trim() ?? '';

	const idpCert = env.SAML_IDP_CERT?.trim() ?? '';

	const spEntityId = env.SAML_SP_ENTITY_ID?.trim() ?? '';

	const acsUrl = env.SAML_ACS_URL?.trim() ?? '';

	const idpIssuer = env.SAML_IDP_ISSUER?.trim() ?? '';

	if (!idpSsoUrl || !idpCert || !spEntityId || !acsUrl || !idpIssuer) {
		throw new Error(
			'SAML requires SAML_IDP_SSO_URL, SAML_IDP_CERT, SAML_SP_ENTITY_ID, SAML_ACS_URL, and SAML_IDP_ISSUER.',
		);
	}

	return {
		idpSsoUrl,
		idpCert,
		spEntityId,
		acsUrl,
		idpIssuer,
		wantAssertionsSigned: samlBoolean(
			env.SAML_WANT_ASSERTION_SIGNED,
			'SAML_WANT_ASSERTION_SIGNED',
			true,
		),
		wantAuthnResponseSigned: samlBoolean(
			env.SAML_WANT_RESPONSE_SIGNED,
			'SAML_WANT_RESPONSE_SIGNED',
			true,
		),
		emailAttribute: env.SAML_EMAIL_ATTRIBUTE?.trim() || undefined,
		subjectAttribute: env.SAML_SUBJECT_ATTRIBUTE?.trim() || undefined,
		identityNamespace: env.SAML_IDENTITY_NAMESPACE?.trim() || undefined,
		spPrivateKey: env.SAML_SP_PRIVATE_KEY?.trim() || undefined,
		spCertificate: env.SAML_SP_CERT?.trim() || undefined,
		disableRequestedAuthnContext: samlBoolean(
			env.SAML_DISABLE_REQUESTED_AUTHN_CONTEXT,
			'SAML_DISABLE_REQUESTED_AUTHN_CONTEXT',
			false,
		),
	};
}

/**
 * Whether `subject` names one person for good. Without a subject attribute it is the NameID,
 * which may then be neither an address nor a one-time value.
 */
function isStableSamlSubject(
	subject: unknown,
	subjectAttribute: string | undefined,
	nameIdFormat?: string,
): subject is string {
	return (
		typeof subject === 'string' &&
		!!subject.trim() &&
		subject.length <= 255 &&
		(!!subjectAttribute ||
			(nameIdFormat !== EMAIL_NAME_ID &&
				nameIdFormat !== TRANSIENT_NAME_ID &&
				!subject.includes('@')))
	);
}

/** The subset of node-saml's SamlConfig this provider sets. */
type NodeSamlOptions = {
	callbackUrl: string;
	entryPoint: string;
	issuer: string;
	idpCert: string;
	audience: string;
	idpIssuer: string;
	acceptedClockSkewMs: number;
	wantAssertionsSigned: boolean;
	wantAuthnResponseSigned: boolean;
	disableRequestedAuthnContext: boolean;
	identifierFormat: null;
	requestIdExpirationPeriodMs: number;
	cacheProvider: ReturnType<SamlRequestCache>;
	validateInResponseTo: 'always';
	// The authoritative replay receipt is stored separately with recipient-aware retention.
	rejectReplayedAssertions: false;
	privateKey?: string;
	signatureAlgorithm: 'sha256';
};

export type NodeSamlModule = {
	SAML: new (options: NodeSamlOptions) => NodeSamlClient;
};

async function defaultLoadNodeSaml(): Promise<NodeSamlModule> {
	const { SAML, ValidateInResponseTo } = await import('@node-saml/node-saml');

	return {
		SAML: class extends SAML {
			constructor(options: NodeSamlOptions) {
				super({ ...options, validateInResponseTo: ValidateInResponseTo.always });
			}
		},
	};
}

async function loadNodeSaml(loader = defaultLoadNodeSaml): Promise<NodeSamlModule> {
	try {
		return await loader();
	} catch (error) {
		throw missingOptionalPeer('@node-saml/node-saml', 'to verify SAML assertions', error);
	}
}

function samlIdentityScope(options: SamlServiceProviderConfig): string {
	return JSON.stringify([
		options.idpIssuer,
		options.spEntityId,
		options.subjectAttribute ?? '',
		options.identityNamespace ?? '',
	]);
}

class SamlServiceProvider {
	private readonly requestCache: SamlRequestCache;
	private readonly identityScope: string;
	private readonly loader: () => Promise<NodeSamlModule>;
	private module: Promise<NodeSamlModule> | undefined;

	private readonly options: Readonly<SamlServiceProviderConfig>;
	private readonly consumeAssertion: (assertionId: string) => Promise<void>;

	constructor(options: SamlServiceProviderOptions) {
		const store = options?.replayStore;

		const consume = store?.consume;

		if (typeof consume !== 'function') {
			throw new TypeError('SAML requires an explicit replayStore with consume().');
		}

		if (options.loadNodeSaml !== undefined && typeof options.loadNodeSaml !== 'function') {
			throw new TypeError('SAML module loader must be a function.');
		}

		this.loader = options.loadNodeSaml ?? defaultLoadNodeSaml;
		this.consumeAssertion = consume.bind(store);
		this.requestCache = options.requestCache;
		const config = {
			idpSsoUrl: options.idpSsoUrl,
			idpCert: options.idpCert,
			spEntityId: options.spEntityId,
			acsUrl: options.acsUrl,
			idpIssuer: options.idpIssuer,
			wantAssertionsSigned: options.wantAssertionsSigned,
			wantAuthnResponseSigned: options.wantAuthnResponseSigned,
			disableRequestedAuthnContext: options.disableRequestedAuthnContext,
			emailAttribute: options.emailAttribute,
			subjectAttribute: options.subjectAttribute,
			identityNamespace: options.identityNamespace,
			spPrivateKey: options.spPrivateKey,
			spCertificate: options.spCertificate,
		};

		requireSamlOption(config.idpSsoUrl, 'idpSsoUrl');
		requireSamlOption(config.idpCert, 'idpCert');
		requireSamlOption(config.spEntityId, 'spEntityId');
		requireSamlOption(config.acsUrl, 'acsUrl');
		requireSamlOption(config.idpIssuer, 'idpIssuer');

		if (config.wantAssertionsSigned === false && config.wantAuthnResponseSigned === false) {
			throw new TypeError('SAML requires an assertion signature, a response signature, or both.');
		}

		if (Boolean(config.spPrivateKey) !== Boolean(config.spCertificate)) {
			throw new TypeError('Configure both the SAML SP signing key and its public certificate.');
		}

		this.options = Object.freeze(config);
		this.identityScope = samlIdentityScope(config);
	}

	private async getClient(relayState: string): Promise<NodeSamlClient> {
		this.module ??= loadNodeSaml(this.loader);
		const { SAML } = await this.module;

		return new SAML({
			callbackUrl: this.options.acsUrl,
			entryPoint: this.options.idpSsoUrl,
			issuer: this.options.spEntityId,
			idpCert: this.options.idpCert,
			audience: this.options.spEntityId,
			idpIssuer: this.options.idpIssuer,
			acceptedClockSkewMs: CLOCK_SKEW_MS,
			wantAssertionsSigned: this.options.wantAssertionsSigned ?? true,
			wantAuthnResponseSigned: this.options.wantAuthnResponseSigned ?? true,
			disableRequestedAuthnContext: this.options.disableRequestedAuthnContext ?? false,
			identifierFormat: null,
			requestIdExpirationPeriodMs: SAML_REQUEST_TTL_MS,
			cacheProvider: this.requestCache(
				JSON.stringify([this.identityScope, this.options.acsUrl, relayState]),
			),
			validateInResponseTo: 'always',
			rejectReplayedAssertions: false,
			...(this.options.spPrivateKey ? { privateKey: this.options.spPrivateKey } : {}),
			signatureAlgorithm: 'sha256',
		});
	}

	async metadata(): Promise<string> {
		const client = await this.getClient('');

		if (!client.generateServiceProviderMetadata) {
			throw new Error('SAML metadata generation is unavailable.');
		}

		return client.generateServiceProviderMetadata(null, this.options.spCertificate ?? null);
	}

	async authorizationUrl(relayState: string): Promise<string> {
		const client = await this.getClient(relayState);

		return await client.getAuthorizeUrlAsync(relayState, undefined, {});
	}

	async consumePost(samlResponse: string, relayState = ''): Promise<OAuthProfile> {
		if (!samlResponse.trim()) {
			throw new Error('SAML response is required.');
		}

		const client = await this.getClient(relayState);

		let result: Awaited<ReturnType<NodeSamlClient['validatePostResponseAsync']>>;

		try {
			result = await client.validatePostResponseAsync({
				SAMLResponse: samlResponse,
				...(relayState ? { RelayState: relayState } : {}),
			});
		} catch (error) {
			throw libraryRefusal(error);
		}

		const { profile, loggedOut } = result;

		if (loggedOut || !profile) {
			throw new IdentityProviderError(
				'provider-signature',
				'SAML assertion did not contain a signed user profile.',
			);
		}

		const issuer = typeof profile.issuer === 'string' ? profile.issuer.trim() : '';

		if (!issuer || !timingSafeCompareString(issuer, this.options.idpIssuer)) {
			throw new IdentityProviderError('provider-claims', 'SAML assertion issuer is invalid.');
		}

		const assertionId = readAssertionId(profile);

		if (!assertionId) {
			throw new Error('SAML assertion did not include an ID.');
		}

		assertBearerRecipient(profile, this.options.acsUrl);
		await assertResponseDestination(profile, this.options.acsUrl);
		await this.consumeAssertion(assertionId);

		const email = this.options.emailAttribute
			? readProfileAttribute(profile, this.options.emailAttribute)
			: (profile.email ??
				profile['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress'] ??
				profile['urn:oid:0.9.2342.19200300.100.1.3'] ??
				(profile.nameIDFormat === EMAIL_NAME_ID ? profile.nameID : undefined));

		if (typeof email !== 'string' || !email.trim()) {
			throw new IdentityProviderError(
				'provider-profile',
				'SAML assertion did not include an email address.',
			);
		}

		const subjectAttribute = this.options.subjectAttribute;

		const subject = subjectAttribute
			? readProfileAttribute(profile, subjectAttribute)
			: profile.nameID;

		if (!isStableSamlSubject(subject, subjectAttribute, profile.nameIDFormat)) {
			throw new IdentityProviderError(
				'provider-profile',
				'SAML assertion did not include a stable subject.',
			);
		}

		if (
			!subjectAttribute &&
			((profile.nameQualifier !== undefined && profile.nameQualifier !== this.options.idpIssuer) ||
				(profile.spNameQualifier !== undefined &&
					profile.spNameQualifier !== this.options.spEntityId))
		) {
			throw new IdentityProviderError(
				'provider-claims',
				'SAML assertion subject qualifier is invalid.',
			);
		}

		return {
			providerUserId: subject,
			providerScope: this.identityScope,
			email,
			name: typeof profile.name === 'string' && profile.name.trim() ? profile.name : email,
		};
	}
}

function createSamlServiceProvider(options: SamlServiceProviderOptions): SamlServiceProvider {
	return new SamlServiceProvider(options);
}

export type {
	SamlAssertionReplayStore,
	SamlRequestCache,
	SamlServiceProviderConfig,
	SamlServiceProviderOptions,
};
export {
	createSamlServiceProvider,
	createSqlSamlAssertionReplayStore,
	isStableSamlSubject,
	REPLAY_RETENTION_MS,
	createSqlSamlRequestCache,
	readSamlEnvOptions,
	samlIdentityScope,
	SamlServiceProvider,
};
