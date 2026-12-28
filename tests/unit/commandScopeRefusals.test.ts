/** What `commandScope` refuses before it reaches a database. */
import { expect, test } from 'bun:test';

import { createSeedAccounts } from '../../src/bootstrap/auth/accountCreation';
import { createEnterpriseConfig } from '../../src/bootstrap/auth/enterpriseConfig';
import { createCommandScope } from '../../src/bootstrap/commandScope';

const environment = {
	SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
	SAML_IDP_CERT: 'certificate',
	SAML_SP_ENTITY_ID: 'https://app.example.test/auth/saml/metadata',
	SAML_ACS_URL: 'https://app.example.test/auth/saml/acs',
	SAML_IDP_ISSUER: 'https://idp.example.test',
};

/** Ask to link `subject`, against a database that fails when it is reached. */
function link(subject: string, settings: Record<string, string> = {}) {
	const { enterpriseLinkTarget } = createEnterpriseConfig(
		{ ...environment, ...settings },
		{ saml: true },
		'https://app.example.test',
		{ secret: 'state-secret-of-sufficient-length-000000', production: false },
		false,
		false,
	);

	const storage = {
		accounts: {
			bindEmails() {
				throw new Error('reached the database');
			},
		},
		environment: {},
		linking: { target: enterpriseLinkTarget, events: {} },
	};

	return createSeedAccounts({} as never, storage as never, 1, () => {}).linkIdentity({
		email: 'a@example.test',
		provider: 'saml',
		subject,
	});
}

test('a subject with surrounding whitespace is not linked', async () => {
	await expect(link(' opaque')).rejects.toThrow('A subject has no surrounding whitespace.');
	await expect(link('opaque\n')).rejects.toThrow('A subject has no surrounding whitespace.');
});

test('a SAML subject that sign-in would refuse is not linked', async () => {
	await expect(link('a@example.test')).rejects.toThrow('Sign-in would refuse that saml subject.');
	await expect(link('x'.repeat(256))).rejects.toThrow('Sign-in would refuse that saml subject.');
	await expect(link('opaque-id')).rejects.toThrow('reached the database');
	// A named attribute may hold an address.
	await expect(link('a@example.test', { SAML_SUBJECT_ATTRIBUTE: 'employee' })).rejects.toThrow(
		'reached the database',
	);
});

test('forEachWorkspace says when it has nothing to list the workspaces with', async () => {
	const scope = createCommandScope({
		environment: {},
		invoke: () => {
			throw new Error('not reached');
		},
		linking: {} as never,
		resolveWorkspace: async () => null,
	});

	await expect(scope.forEachWorkspace(() => {})).rejects.toThrow('over app.operations');
});
