import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
	createSamlServiceProvider,
	type NodeSamlModule,
	readSamlEnvOptions,
	SamlServiceProvider,
	type SamlServiceProviderOptions,
} from '#core/auth/saml/samlServiceProvider';

import { InMemorySamlAssertionReplayStore } from '../helpers/inMemorySamlReplayStore';
import { createMemorySamlRequestCache } from '../helpers/inMemorySamlRequestCache';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createSignedSamlResponse, samlFixtureRequestId } from '../helpers/samlFixture';

const SP_ENTITY = 'https://sp.example.test/metadata';

const ACS = 'https://app.example.test/auth/saml/acs';

const SSO = 'https://idp.example.test/sso';

const IDP_ISSUER = 'https://idp.example.test/metadata';

type Confirmation = {
	$?: { Method?: string };
	SubjectConfirmationData?: Array<{
		$?: { Recipient?: string; NotBefore?: string; NotOnOrAfter?: string };
	}>;
};

function validConfirmation(): Confirmation {
	return {
		$: { Method: 'urn:oasis:names:tc:SAML:2.0:cm:bearer' },
		SubjectConfirmationData: [
			{ $: { Recipient: ACS, NotOnOrAfter: new Date(Date.now() + 300000).toISOString() } },
		],
	};
}

function verifiedResponse() {
	return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" Destination="${ACS}"/>`;
}

function verifiedAssertion(id: string, confirmations: Confirmation[] = [validConfirmation()]) {
	return { Assertion: { $: { ID: id }, Subject: [{ SubjectConfirmation: confirmations }] } };
}

let loadSaml: (() => Promise<NodeSamlModule>) | undefined;

function samlProvider(options: SamlServiceProviderOptions) {
	return new SamlServiceProvider({ loadNodeSaml: loadSaml, ...options });
}

const RELAY = 'fixture-relay-state';

async function solicited(
	provider: SamlServiceProvider,
	fixture: Awaited<ReturnType<typeof createSignedSamlResponse>>,
	overrides: Parameters<typeof createSignedSamlResponse>[0] = {},
) {
	return createSignedSamlResponse({
		cert: fixture.cert,
		privateKey: fixture.privateKey,
		requestId: samlFixtureRequestId(await provider.authorizationUrl(RELAY)),
		...overrides,
	});
}

let replayStore: InMemorySamlAssertionReplayStore;

beforeEach(() => {
	replayStore = new InMemorySamlAssertionReplayStore();
});

afterEach(() => {
	loadSaml = undefined;
});

describe('SamlServiceProvider', () => {
	test('rejects a value that is not an options object', () => {
		// @ts-expect-error The provider takes IdP options, not a login URL.
		expect(() => createSamlServiceProvider('https://idp.example.com/login')).toThrow(
			'SAML requires an explicit replayStore with consume().',
		);
	});

	test('the authorization URL carries a request and a blank response is refused', async () => {
		const fixture = await createSignedSamlResponse();

		const provider = createSamlServiceProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		expect(await provider.authorizationUrl('relay-state')).toContain('SAMLRequest=');
		await expect(provider.consumePost('   ')).rejects.toThrow('SAML response is required');
	});

	test('readSamlEnvOptions requires IdP metadata', () => {
		const previous = {
			sso: process.env.SAML_IDP_SSO_URL,
			cert: process.env.SAML_IDP_CERT,
			entity: process.env.SAML_SP_ENTITY_ID,
			acs: process.env.SAML_ACS_URL,
			issuer: process.env.SAML_IDP_ISSUER,
		};

		delete process.env.SAML_IDP_SSO_URL;
		delete process.env.SAML_IDP_CERT;
		delete process.env.SAML_SP_ENTITY_ID;
		delete process.env.SAML_ACS_URL;
		delete process.env.SAML_IDP_ISSUER;
		try {
			expect(() => readSamlEnvOptions(process.env)).toThrow('SAML requires');
		} finally {
			restoreEnvVar('SAML_IDP_SSO_URL', previous.sso);
			restoreEnvVar('SAML_IDP_CERT', previous.cert);
			restoreEnvVar('SAML_SP_ENTITY_ID', previous.entity);
			restoreEnvVar('SAML_ACS_URL', previous.acs);
			restoreEnvVar('SAML_IDP_ISSUER', previous.issuer);
		}
	});

	test('createSamlServiceProvider reads env options', async () => {
		const fixture = await createSignedSamlResponse();

		const previous = {
			sso: process.env.SAML_IDP_SSO_URL,
			cert: process.env.SAML_IDP_CERT,
			entity: process.env.SAML_SP_ENTITY_ID,
			acs: process.env.SAML_ACS_URL,
			issuer: process.env.SAML_IDP_ISSUER,
		};

		process.env.SAML_IDP_SSO_URL = SSO;
		process.env.SAML_IDP_CERT = fixture.cert;
		process.env.SAML_SP_ENTITY_ID = SP_ENTITY;
		process.env.SAML_ACS_URL = ACS;
		process.env.SAML_IDP_ISSUER = 'https://idp.example.test/metadata';
		try {
			expect(
				createSamlServiceProvider({
					...readSamlEnvOptions(process.env),
					replayStore,
					requestCache: createMemorySamlRequestCache(),
				}),
			).toBeInstanceOf(SamlServiceProvider);
		} finally {
			restoreEnvVar('SAML_IDP_SSO_URL', previous.sso);
			restoreEnvVar('SAML_IDP_CERT', previous.cert);
			restoreEnvVar('SAML_SP_ENTITY_ID', previous.entity);
			restoreEnvVar('SAML_ACS_URL', previous.acs);
			restoreEnvVar('SAML_IDP_ISSUER', previous.issuer);
		}
	});

	test('readSamlEnvOptions honors issuer and response-signature flags', () => {
		const previous = {
			sso: process.env.SAML_IDP_SSO_URL,
			cert: process.env.SAML_IDP_CERT,
			entity: process.env.SAML_SP_ENTITY_ID,
			acs: process.env.SAML_ACS_URL,
			issuer: process.env.SAML_IDP_ISSUER,
			signed: process.env.SAML_WANT_RESPONSE_SIGNED,
		};

		process.env.SAML_IDP_SSO_URL = SSO;
		process.env.SAML_IDP_CERT = 'cert';
		process.env.SAML_SP_ENTITY_ID = SP_ENTITY;
		process.env.SAML_ACS_URL = ACS;
		process.env.SAML_IDP_ISSUER = 'https://idp.example.test';
		delete process.env.SAML_WANT_RESPONSE_SIGNED;
		try {
			const opts = readSamlEnvOptions(process.env);

			expect(opts.idpIssuer).toBe('https://idp.example.test');
			expect(opts.wantAuthnResponseSigned).toBe(true);
			expect(opts.disableRequestedAuthnContext).toBe(false);
			process.env.SAML_WANT_RESPONSE_SIGNED = 'false';
			expect(readSamlEnvOptions(process.env).wantAuthnResponseSigned).toBe(false);
		} finally {
			restoreEnvVar('SAML_IDP_SSO_URL', previous.sso);
			restoreEnvVar('SAML_IDP_CERT', previous.cert);
			restoreEnvVar('SAML_SP_ENTITY_ID', previous.entity);
			restoreEnvVar('SAML_ACS_URL', previous.acs);
			restoreEnvVar('SAML_IDP_ISSUER', previous.issuer);
			restoreEnvVar('SAML_WANT_RESPONSE_SIGNED', previous.signed);
		}
	});

	test('authorizationUrl returns an IdP redirect', async () => {
		const fixture = await createSignedSamlResponse();

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		const url = await provider.authorizationUrl('relay-state');

		expect(url).toContain('SAMLRequest=');
		expect(url).toContain('RelayState=relay-state');
	});

	test('consumePost rejects an empty response', async () => {
		const fixture = await createSignedSamlResponse();

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(provider.consumePost('   ')).rejects.toThrow('SAML response is required');
	});

	test('consumePost rejects an unsigned assertion', async () => {
		const fixture = await createSignedSamlResponse({ signed: false });

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(
			provider.consumePost(
				(await solicited(provider, fixture, { signed: false })).responseB64,
				RELAY,
			),
		).rejects.toThrow();
	});

	test('consumePost rejects a wrong audience', async () => {
		const fixture = await createSignedSamlResponse({ audience: 'https://other.example/metadata' });

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(
			provider.consumePost(
				(await solicited(provider, fixture, { audience: 'https://other.example/metadata' }))
					.responseB64,
				RELAY,
			),
		).rejects.toThrow('audience');
	});

	// Each document is refused by node-saml itself, whose message is all it says of why.
	test.each([
		['provider-signature', 'an unsigned assertion', { signed: false }],
		['request-correlation', 'an answer to no request of ours', { requestId: 'unknown-request' }],
		['provider-claims', 'an expired assertion', { validForMs: -10 * 60_000 }],
		['provider-claims', 'another audience', { audience: 'https://other.example/metadata' }],
		['provider-claims', 'another issuer', { issuer: 'https://signature.example/metadata' }],
		['provider-signature', 'a reference without a URI', { strip: / URI="#[^"]*"/gu }],
		[
			'provider-signature',
			'a reference without a digest',
			{ strip: /<DigestValue>[^<]*<\/DigestValue>/gu },
		],
	] as const)('the refusal is reported as %s for %s', async (reason, _name, wrong) => {
		const fixture = await createSignedSamlResponse({ audience: SP_ENTITY });

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		const response = await solicited(provider, fixture, { audience: SP_ENTITY, ...wrong });

		const xml = Buffer.from(response.responseB64, 'base64').toString('utf8');

		const sent = 'strip' in wrong ? xml.replace(wrong.strip, '') : xml;

		await expect(
			provider.consumePost(Buffer.from(sent).toString('base64'), RELAY),
		).rejects.toMatchObject({
			name: 'IdentityProviderError',
			reason,
		});
	});

	test('a failure of the library that is no error leaves as it is', async () => {
		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync(): Promise<never> {
					throw 'library failure';
				}
			},
		});

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'certificate',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(provider.consumePost('Zg==')).rejects.toBe('library failure');
	});

	test('consumePost accepts a signed assertion and rejects replay', async () => {
		const fixture = await createSignedSamlResponse({
			audience: SP_ENTITY,
			destination: ACS,
		});

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		const correlated = await solicited(provider, fixture);

		const profile = await provider.consumePost(correlated.responseB64, RELAY);

		expect(profile.email).toBe(fixture.email);
		expect(profile.providerUserId).toBeTruthy();
		await expect(provider.consumePost(correlated.responseB64, RELAY)).rejects.toThrow(
			'InResponseTo',
		);
	});

	test('rejects a validly signed assertion for a different bearer recipient', async () => {
		const fixture = await createSignedSamlResponse({
			audience: SP_ENTITY,
			destination: ACS,
			recipient: `${ACS}/other`,
		});

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(
			provider.consumePost(
				(await solicited(provider, fixture, { recipient: `${ACS}/other` })).responseB64,
				RELAY,
			),
		).rejects.toThrow('bearer recipient');
	});

	test('rejects a signed response destination independently of a correct bearer recipient', async () => {
		const fixture = await createSignedSamlResponse({
			audience: SP_ENTITY,
			destination: `${ACS}/other`,
			recipient: ACS,
		});

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(
			provider.consumePost(
				(await solicited(provider, fixture, { destination: `${ACS}/other`, recipient: ACS }))
					.responseB64,
				RELAY,
			),
		).rejects.toThrow('response destination');
	});

	test('checks assertion ID and response destination before consuming replay state', async () => {
		let xml = '';

		let assertionId = '';

		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return {
						loggedOut: false,
						profile: {
							issuer: IDP_ISSUER,
							email: 'destination@example.test',
							nameID: 'destination-subject',
							getAssertion: () => verifiedAssertion(assertionId),
							getSamlResponseXml: () => xml,
						},
					};
				}
			},
		});
		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(provider.consumePost('Zg==')).rejects.toThrow('did not include an ID');
		assertionId = 'destination-test';

		for (const value of [
			'',
			'<broken',
			"<?xml version='1.0'?>",
			verifiedResponse().replace('Response', 'Other'),
			verifiedResponse().replace('urn:oasis:names:tc:SAML:2.0:protocol', 'urn:other'),
			verifiedResponse().replace(` Destination="${ACS}"`, ''),
			verifiedResponse().replace(ACS, `${ACS}/other`),
			`<!DOCTYPE samlp:Response>${verifiedResponse()}`,
		]) {
			xml = value;
			await expect(provider.consumePost('Zg==')).rejects.toThrow('response destination');
		}

		xml = verifiedResponse();
		expect((await provider.consumePost('Zg==')).email).toBe('destination@example.test');
		await expect(provider.consumePost('Zg==')).rejects.toThrow('replay');
	});

	test('requires one matching unexpired bearer confirmation before consuming replay state', async () => {
		let assertion: ReturnType<typeof verifiedAssertion> | undefined;

		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return {
						loggedOut: false,
						profile: {
							ID: 'bearer-test',
							issuer: IDP_ISSUER,
							email: 'bearer@example.test',
							nameID: 'bearer-subject',
							getSamlResponseXml: verifiedResponse,
							getAssertion: () => assertion ?? {},
						},
					};
				}
			},
		});
		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(provider.consumePost('Zg==')).rejects.toThrow('bearer recipient');
		const longLived: Confirmation = {
			$: validConfirmation().$,
			SubjectConfirmationData: [
				{ $: { Recipient: ACS, NotOnOrAfter: new Date(Date.now() + 3600000).toISOString() } },
			],
		};

		const invalid: Confirmation[][] = [
			[longLived],
			[validConfirmation(), longLived],
			[longLived, validConfirmation()],
			[],
			[{}],
			[{ $: { Method: 'other' } }],
			[{ $: validConfirmation().$, SubjectConfirmationData: [] }],
			[{ $: validConfirmation().$, SubjectConfirmationData: [{}] }],
			[{ $: validConfirmation().$, SubjectConfirmationData: [{ $: { Recipient: ACS } }] }],
			...['not-a-time', new Date(Date.now() - 60000).toISOString()].map((NotOnOrAfter) => [
				{
					$: validConfirmation().$,
					SubjectConfirmationData: [{ $: { Recipient: ACS, NotOnOrAfter } }],
				},
			]),
			[
				{
					$: validConfirmation().$,
					SubjectConfirmationData: [
						{
							$: {
								...validConfirmation().SubjectConfirmationData?.[0]?.$,
								NotBefore: new Date().toISOString(),
							},
						},
					],
				},
			],
			// A valid time on another recipient must not validate an expired matching recipient.
			[
				{
					$: validConfirmation().$,
					SubjectConfirmationData: [
						{
							$: {
								Recipient: `${ACS}/other`,
								NotOnOrAfter: new Date(Date.now() + 60000).toISOString(),
							},
						},
					],
				},
				{
					$: validConfirmation().$,
					SubjectConfirmationData: [
						{ $: { Recipient: ACS, NotOnOrAfter: new Date(Date.now() - 60000).toISOString() } },
					],
				},
			],
		];

		for (const confirmations of invalid) {
			assertion = verifiedAssertion('bearer-test', confirmations);
			await expect(provider.consumePost('Zg==')).rejects.toThrow('bearer recipient');
		}

		assertion = verifiedAssertion('bearer-test', [{ $: { Method: 'other' } }, validConfirmation()]);
		expect((await provider.consumePost('Zg==')).email).toBe('bearer@example.test');
		await expect(provider.consumePost('Zg==')).rejects.toThrow('replay');
	});

	test('keeps unrelated identity provider validation errors intact', async () => {
		const failure = new Error('SAML validation is unavailable.');

		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync(): Promise<never> {
					throw failure;
				}
			},
		});
		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(provider.consumePost('Zg==')).rejects.toBe(failure);
	});

	test('consumePost rejects a signed assertion from a different IdP issuer', async () => {
		const fixture = await createSignedSamlResponse({
			audience: SP_ENTITY,
			destination: ACS,
			issuer: 'https://evil.example/idp',
		});

		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: fixture.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(
			provider.consumePost(
				(await solicited(provider, fixture, { issuer: 'https://evil.example/idp' })).responseB64,
				RELAY,
			),
		).rejects.toThrow('Unknown SAML issuer');
	});

	test('consumePost surfaces logged-out and missing-email profiles', async () => {
		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return {
						profile: {
							ID: 'assert-missing-email',
							nameID: 'x',
							issuer: IDP_ISSUER,
							getSamlResponseXml: verifiedResponse,
							getAssertion: () => verifiedAssertion('assert-missing-email'),
						},
						loggedOut: false,
					};
				}
			},
		});
		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(provider.consumePost('Zg==')).rejects.toThrow('email address');

		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return {
						profile: {
							ID: 'assert-wrong-issuer',
							nameID: 'x',
							email: 'stolen@example.test',
							issuer: 'https://evil.example/idp',
						},
						loggedOut: false,
					};
				}
			},
		});
		const wrongIssuer = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(wrongIssuer.consumePost('Zg==')).rejects.toThrow('issuer is invalid');

		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return { profile: null, loggedOut: true };
				}
			},
		});
		const loggedOut = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(loggedOut.consumePost('Zg==')).rejects.toThrow('signed user profile');
	});

	test('maps the email OID attribute and keeps replay IDs after the old cache TTL', async () => {
		const now = Date.now();

		const originalNow = Date.now;

		Date.now = () => now;
		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return {
						profile: {
							ID: 'assert-1',
							getSamlResponseXml: verifiedResponse,
							getAssertion: () => verifiedAssertion('assert-1'),
							nameID: 'nid',
							issuer: IDP_ISSUER,
							'urn:oid:0.9.2342.19200300.100.1.3': 'oid@example.test',
							sessionIndex: ['s1'],
						},
						loggedOut: false,
					};
				}
			},
		});
		try {
			const provider = samlProvider({
				replayStore,
				requestCache: createMemorySamlRequestCache(),
				idpSsoUrl: SSO,
				idpIssuer: IDP_ISSUER,
				idpCert: 'cert',
				spEntityId: SP_ENTITY,
				acsUrl: ACS,
			});

			const profile = await provider.consumePost('Zg==');

			expect(profile).toEqual({
				providerUserId: 'nid',
				providerScope: JSON.stringify([IDP_ISSUER, SP_ENTITY, '', '']),
				email: 'oid@example.test',
				name: 'oid@example.test',
			});
			Date.now = () => now + 11 * 60 * 1000;
			await expect(provider.consumePost('Zg==')).rejects.toThrow('replay');
		} finally {
			Date.now = originalNow;
		}

		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return {
						profile: {
							email: 'fallback@example.test',
							name: 'Pat',
							sessionIndex: 's',
							issuer: IDP_ISSUER,
						},
						loggedOut: false,
					};
				}
			},
		});
		const fallback = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(fallback.consumePost('Zg==')).rejects.toThrow('did not include an ID');

		loadSaml = async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return {
						profile: {
							email: 'from-assertion@example.test',
							nameID: 'from-assertion-subject',
							issuer: IDP_ISSUER,
							getSamlResponseXml: verifiedResponse,
							getAssertion: () => verifiedAssertion('assert-from-xml'),
						},
						loggedOut: false,
					};
				}
			},
		});
		const fromXml = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		expect((await fromXml.consumePost('Zg==')).email).toBe('from-assertion@example.test');
		await expect(fromXml.consumePost('Zg==')).rejects.toThrow('replay');
	});

	test('honors wantAuthnResponseSigned from options', async () => {
		let captured: Record<string, unknown> | undefined;

		loadSaml = async () => ({
			SAML: class {
				constructor(options: Record<string, unknown>) {
					captured = options;
				}
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return { profile: null, loggedOut: false };
				}
			},
		});
		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
			wantAuthnResponseSigned: true,
		});

		await provider.authorizationUrl('relay');
		expect(captured?.wantAuthnResponseSigned).toBe(true);
		expect(captured?.disableRequestedAuthnContext).toBe(false);
		expect(captured?.idpIssuer).toBe(IDP_ISSUER);
	});

	test('defaults wantAuthnResponseSigned to true and requests AuthnContext', async () => {
		let captured: Record<string, unknown> | undefined;

		loadSaml = async () => ({
			SAML: class {
				constructor(options: Record<string, unknown>) {
					captured = options;
				}
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return { profile: null, loggedOut: false };
				}
			},
		});
		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await provider.authorizationUrl('relay');
		expect(captured?.wantAuthnResponseSigned).toBe(true);
		expect(captured?.disableRequestedAuthnContext).toBe(false);
	});

	test('rejects a missing IdP issuer', () => {
		expect(() =>
			samlProvider({
				replayStore,
				requestCache: createMemorySamlRequestCache(),
				idpSsoUrl: SSO,
				idpIssuer: '  ',
				idpCert: 'cert',
				spEntityId: SP_ENTITY,
				acsUrl: ACS,
			}),
		).toThrow('idpIssuer is required');
	});

	test('missing optional peer becomes a missingOptionalPeer error', async () => {
		loadSaml = async () => {
			throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' });
		};
		const provider = samlProvider({
			replayStore,
			requestCache: createMemorySamlRequestCache(),
			idpSsoUrl: SSO,
			idpIssuer: IDP_ISSUER,
			idpCert: 'cert',
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
		});

		await expect(provider.authorizationUrl('x')).rejects.toThrow('@node-saml/node-saml');
	});
});

test('explicit SAML replay dependency rejects missing/malformed values before loading the verifier', () => {
	let loads = 0;

	loadSaml = async () => {
		loads++;
		throw new Error('must not load');
	};
	const config = {
		idpSsoUrl: SSO,
		idpCert: 'certificate',
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		idpIssuer: IDP_ISSUER,
	};

	for (const options of [
		undefined,
		config,
		{ ...config, replayStore: {} },
		{ ...config, replayStore: { consume: 1 } },
	]) {
		expect(() => Reflect.construct(SamlServiceProvider, [options])).toThrow('explicit replayStore');
	}

	expect(loads).toBe(0);
});

test('SAML captures validation config and exact store method; explicit instances remain independent', async () => {
	const fixture = await createSignedSamlResponse({
		audience: SP_ENTITY,
		destination: ACS,
		issuer: IDP_ISSUER,
	});

	const original = new InMemorySamlAssertionReplayStore();

	const options = {
		idpSsoUrl: SSO,
		idpCert: fixture.cert,
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		idpIssuer: IDP_ISSUER,
		wantAssertionsSigned: true,
		wantAuthnResponseSigned: true,
		replayStore: original,
		requestCache: createMemorySamlRequestCache(),
	};

	const provider = samlProvider(options);

	options.idpIssuer = 'https://attacker.invalid';
	options.acsUrl = 'https://attacker.invalid/acs';
	options.wantAssertionsSigned = false;
	options.wantAuthnResponseSigned = false;
	options.replayStore = new InMemorySamlAssertionReplayStore();
	original.consume = async () => {
		throw new Error('replaced consume must not run');
	};
	const correlated = await solicited(provider, fixture);

	expect((await provider.consumePost(correlated.responseB64, RELAY)).email).toBeTruthy();
	const unsigned = await createSignedSamlResponse({
		audience: SP_ENTITY,
		destination: ACS,
		issuer: IDP_ISSUER,
		cert: fixture.cert,
		privateKey: fixture.privateKey,
		signed: false,
	});

	await expect(
		provider.consumePost(
			(await solicited(provider, unsigned, { signed: false })).responseB64,
			RELAY,
		),
	).rejects.toThrow();
	await expect(provider.consumePost(correlated.responseB64, RELAY)).rejects.toThrow('InResponseTo');
	const separate = samlProvider({
		idpSsoUrl: SSO,
		idpCert: fixture.cert,
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		idpIssuer: IDP_ISSUER,
		replayStore: new InMemorySamlAssertionReplayStore(),
		requestCache: createMemorySamlRequestCache(),
	});

	expect(
		(await separate.consumePost((await solicited(separate, fixture)).responseB64, RELAY)).email,
	).toBeTruthy();
});

test('a supplied replay-store failure escapes the provider without replacement', async () => {
	const fixture = await createSignedSamlResponse({
		audience: SP_ENTITY,
		destination: ACS,
		issuer: IDP_ISSUER,
	});

	const failure = new Error('explicit replay store unavailable');

	const provider = samlProvider({
		idpSsoUrl: SSO,
		idpCert: fixture.cert,
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		idpIssuer: IDP_ISSUER,
		replayStore: {
			consume: async () => {
				throw failure;
			},
		},
		requestCache: createMemorySamlRequestCache(),
	});

	await expect(
		provider.consumePost((await solicited(provider, fixture)).responseB64, RELAY),
	).rejects.toBe(failure);
});

test('correlates concurrent browser flows across service instances and supports one selected signature', async () => {
	const material = await createSignedSamlResponse();

	const requestCache = createMemorySamlRequestCache();

	for (const signed of ['assertion', 'response'] as const) {
		const config = {
			idpSsoUrl: SSO,
			idpCert: material.cert,
			spEntityId: SP_ENTITY,
			acsUrl: ACS,
			idpIssuer: IDP_ISSUER,
			wantAssertionsSigned: signed === 'assertion',
			wantAuthnResponseSigned: signed === 'response',
			requestCache,
			replayStore,
		};

		const first = samlProvider(config);

		const second = samlProvider(config);

		const relayA = `${signed}-relay-a`;

		const relayB = `${signed}-relay-b`;

		const a = await first.authorizationUrl(relayA);

		const b = await first.authorizationUrl(relayB);

		const fixtureA = await createSignedSamlResponse({
			...material,
			signed,
			requestId: samlFixtureRequestId(a),
		});

		const fixtureB = await createSignedSamlResponse({
			...material,
			signed,
			requestId: samlFixtureRequestId(b),
		});

		await expect(second.consumePost(fixtureA.responseB64, relayB)).rejects.toThrow('InResponseTo');
		await expect(second.consumePost(fixtureB.responseB64, relayB)).resolves.toMatchObject({
			providerUserId: 'sample-persistent-subject',
		});
		const duplicate = await Promise.allSettled([
			first.consumePost(fixtureA.responseB64, relayA),
			second.consumePost(fixtureA.responseB64, relayA),
		]);

		expect(duplicate.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
	}
});

test('SAML configuration rejects malformed environment booleans and unsafe provider options', () => {
	const environment = {
		SAML_IDP_SSO_URL: SSO,
		SAML_IDP_CERT: 'certificate',
		SAML_SP_ENTITY_ID: SP_ENTITY,
		SAML_ACS_URL: ACS,
		SAML_IDP_ISSUER: IDP_ISSUER,
	};

	for (const key of ['SAML_WANT_ASSERTION_SIGNED', 'SAML_WANT_RESPONSE_SIGNED']) {
		expect(() => readSamlEnvOptions({ ...environment, [key]: 'on' })).toThrow(
			`${key} must be true or false.`,
		);
	}

	const options = {
		...readSamlEnvOptions(environment),
		replayStore,
		requestCache: createMemorySamlRequestCache(),
	};

	expect(() =>
		Reflect.construct(SamlServiceProvider, [{ ...options, loadNodeSaml: 'invalid' }]),
	).toThrow('SAML module loader must be a function.');
	expect(() =>
		samlProvider({ ...options, wantAssertionsSigned: false, wantAuthnResponseSigned: false }),
	).toThrow('SAML requires an assertion signature, a response signature, or both.');
	expect(() => samlProvider({ ...options, spPrivateKey: 'key' })).toThrow(
		'Configure both the SAML SP signing key and its public certificate.',
	);
	expect(() => samlProvider({ ...options, spCertificate: 'certificate' })).toThrow(
		'Configure both the SAML SP signing key and its public certificate.',
	);
});

test('SAML metadata advertises the ACS and configured SP signing certificate', async () => {
	const material = await createSignedSamlResponse();

	const options = {
		idpSsoUrl: SSO,
		idpIssuer: IDP_ISSUER,
		idpCert: material.cert,
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		replayStore,
		requestCache: createMemorySamlRequestCache(),
	};

	const unsigned = await samlProvider(options).metadata();

	expect(unsigned).toContain(`entityID="${SP_ENTITY}"`);
	expect(unsigned).toContain(`Location="${ACS}"`);
	expect(unsigned).toContain('AuthnRequestsSigned="false"');
	expect(unsigned).not.toContain('use="signing"');

	const signed = await samlProvider({
		...options,
		spPrivateKey: material.privateKey,
		spCertificate: material.cert,
	}).metadata();

	expect(signed).toContain('AuthnRequestsSigned="true"');
	expect(signed).toContain('use="signing"');
	const certificate = material.cert.replace(/-----[^\n]*-----|\s/gu, '');

	expect(signed.replace(/\s/gu, '')).toContain(certificate);
});

test('SAML reports when the optional dependency does not provide metadata generation', async () => {
	const provider = samlProvider({
		idpSsoUrl: SSO,
		idpIssuer: IDP_ISSUER,
		idpCert: 'certificate',
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		replayStore,
		requestCache: createMemorySamlRequestCache(),
		loadNodeSaml: async () => ({
			SAML: class {
				async getAuthorizeUrlAsync() {
					return SSO;
				}
				async validatePostResponseAsync() {
					return { profile: null, loggedOut: false };
				}
			},
		}),
	});

	await expect(provider.metadata()).rejects.toThrow('SAML metadata generation is unavailable.');
});

test('SAML binds signed profiles to configured stable attributes and their identity namespace', async () => {
	const material = await createSignedSamlResponse();

	const options = {
		idpSsoUrl: SSO,
		idpIssuer: IDP_ISSUER,
		idpCert: material.cert,
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		replayStore,
		requestCache: createMemorySamlRequestCache(),
		emailAttribute: 'work-email',
		subjectAttribute: 'employee-id',
		identityNamespace: 'directory-v2',
	};

	const provider = samlProvider(options);

	const transient = {
		nameId: 'transient-login-id',
		nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
	};

	const missingEmail = await solicited(provider, material, {
		attributes: { 'employee-id': 'worker-72' },
	});

	await expect(provider.consumePost(missingEmail.responseB64, RELAY)).rejects.toThrow(
		'did not include an email address',
	);
	const missingSubject = await solicited(provider, material, {
		attributes: { 'work-email': 'employee@example.test' },
	});

	await expect(provider.consumePost(missingSubject.responseB64, RELAY)).rejects.toThrow(
		'did not include a stable subject',
	);
	const signed = await solicited(provider, material, {
		...transient,
		attributes: { 'employee-id': 'worker-72', 'work-email': 'employee@example.test' },
	});

	await expect(provider.consumePost(signed.responseB64, RELAY)).resolves.toEqual({
		providerUserId: 'worker-72',
		providerScope: JSON.stringify([IDP_ISSUER, SP_ENTITY, 'employee-id', 'directory-v2']),
		email: 'employee@example.test',
		name: 'SAML User',
	});
});

test('SAML NameID must be durable and qualified for the configured IdP and SP', async () => {
	const material = await createSignedSamlResponse();

	const provider = samlProvider({
		idpSsoUrl: SSO,
		idpIssuer: IDP_ISSUER,
		idpCert: material.cert,
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		replayStore,
		requestCache: createMemorySamlRequestCache(),
	});

	for (const nameId of [
		{ nameId: 'opaque', nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' },
		{ nameId: 'employee@example.test' },
		{ nameId: 'x'.repeat(256) },
	]) {
		const signed = await solicited(provider, material, nameId);

		await expect(provider.consumePost(signed.responseB64, RELAY)).rejects.toThrow(
			'did not include a stable subject',
		);
	}

	for (const qualifiers of [
		{ nameQualifier: 'https://other.example.test/idp', spNameQualifier: SP_ENTITY },
		{ nameQualifier: IDP_ISSUER, spNameQualifier: 'https://other.example.test/sp' },
	]) {
		const signed = await solicited(provider, material, qualifiers);

		await expect(provider.consumePost(signed.responseB64, RELAY)).rejects.toThrow(
			'subject qualifier is invalid',
		);
	}

	const signed = await solicited(provider, material, {
		nameQualifier: IDP_ISSUER,
		spNameQualifier: SP_ENTITY,
	});

	await expect(provider.consumePost(signed.responseB64, RELAY)).resolves.toMatchObject({
		providerUserId: 'sample-persistent-subject',
	});
});

test('Entra assertion-only sign-in binds the object identifier and reads the signed email URI', async () => {
	const fixture = await createSignedSamlResponse();

	const subjectAttribute = 'http://schemas.microsoft.com/identity/claims/objectidentifier';

	const provider = samlProvider({
		idpSsoUrl: SSO,
		idpCert: fixture.cert,
		spEntityId: SP_ENTITY,
		acsUrl: ACS,
		idpIssuer: IDP_ISSUER,
		wantAssertionsSigned: true,
		wantAuthnResponseSigned: false,
		subjectAttribute,
		replayStore,
		requestCache: createMemorySamlRequestCache(),
	});

	const signed = await solicited(provider, fixture, {
		signed: 'assertion',
		emailAttribute: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
		email: 'person@example.test',
		nameId: 'person@example.test',
		nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
		attributes: { [subjectAttribute]: 'stable-directory-id' },
	});

	const profile = await provider.consumePost(signed.responseB64, RELAY);

	expect(profile.providerUserId).toBe('stable-directory-id');
	expect(profile.email).toBe('person@example.test');
	await expect(provider.consumePost(signed.responseB64, RELAY)).rejects.toThrow();
});
