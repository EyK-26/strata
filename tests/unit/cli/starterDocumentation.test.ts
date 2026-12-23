import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan';
import { renderAgentInstructions } from '../../../packages/strata-starter/src/renderAgentInstructions';
import {
	renderApiDocs,
	renderReadme,
} from '../../../packages/strata-starter/src/renderDocumentation';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture';

test('the API reference lists the selected enterprise sign-in routes a React app serves', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(
			parseFixtureArgs(['--frontend=react', '--oauth-github', '--oidc', '--saml', '--yes']),
		),
	);

	const docs = renderApiDocs('app', plan);

	for (const route of [
		'`/auth/github`',
		'`/auth/github/callback`',
		'`/auth/oidc`',
		'`/auth/oidc/callback`',
		'`/auth/saml`',
		'`/auth/saml/metadata`',
	]) {
		expect(docs).toContain(`| \`GET\` | ${route} |`);
	}

	expect(docs).toContain('| `POST` | `/auth/saml/acs` |');
});

test('React workspace guidance distinguishes browser verification and cookie rotation from JSON and bearer flows', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(parseFixtureArgs(['--frontend=react', '--tenancy=rls', '--api-tokens', '--yes'])),
	);

	const readme = renderReadme('app', plan);

	const agents = renderAgentInstructions('app', plan);

	expect(readme).toContain(
		'When you are signed in to that account, verification returns you to `/`.',
	);
	expect(readme).toContain('For JSON verification use signed `POST /api/v1/auth/verify-email`.');
	expect(readme).toContain(
		'Refresh the token after a successful session sign-in, session logout or browser MFA enrollment',
	);
	expect(readme).toContain('This account endpoint can be used before joining it.');
	expect(readme).not.toContain('](docs/API.md)');
	expect(agents).toContain('identity-only policy on account routes such as invitation acceptance');
	expect(agents).toContain('(README.md#accounts-and-sign-in)');
});

test('bearer-only guidance requires the setup proof and distinguishes MFA enrollment from management', () => {
	const plan = compileStarterFeatures(fixtureLayers(parseFixtureArgs(['--frontend=api', '--yes'])));

	const docs = renderApiDocs('app', plan);

	const readme = renderReadme('app', plan);

	expect(docs).toContain(
		'Submit `{ code, setupToken }` with the current token and `X-Password-Confirmation`. Keep the replacement identity-only token.',
	);
	expect(docs).toContain('Submit `{ action, code, password }`');
	expect(docs).toContain('Both actions revoke current credentials without issuing a replacement.');
	// The setup secret needs a confirmation on bearer apps too.
	expect(docs).toContain(
		'Confirm the password with the current token. Returns `{ confirmation, expiresAt }`',
	);
	expect(docs).not.toContain('/auth/saml');
	expect(docs).not.toContain('`/api/v1/auth/csrf`');
	expect(readme).toContain('[generated API guide](docs/API.md)');
	expect(readme).not.toContain('verification returns you to `/`');
});

test('the first administrator enrolls MFA with the current confirmation and setup token', () => {
	for (const frontend of ['react', 'api']) {
		const plan = compileStarterFeatures(
			fixtureLayers(parseFixtureArgs([`--frontend=${frontend}`, '--mfa', '--yes'])),
		);

		const readme = renderReadme('app', plan);

		expect(readme).toContain('submit `{ code, setupToken }`');
		expect(readme).not.toContain('secret, proof');
		expect(readme.includes('send the returned value as `X-Password-Confirmation`')).toBe(
			frontend === 'api',
		);
	}
});
