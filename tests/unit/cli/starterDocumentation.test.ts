import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/create-strata/src/featurePlan';
import { renderAgentInstructions } from '../../../packages/create-strata/src/renderAgentInstructions';
import {
	renderApiDocs,
	renderReadme,
} from '../../../packages/create-strata/src/renderDocumentation';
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

test('a React README points at the account guidance AGENTS.md links to', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(parseFixtureArgs(['--frontend=react', '--tenancy=rls', '--api-tokens', '--yes'])),
	);

	const readme = renderReadme('app', plan);

	const agents = renderAgentInstructions('app', plan);

	expect(readme).not.toContain('](docs/API.md)');
	expect(readme).toContain('## Accounts and sign-in');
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
	expect(readme).toContain('[API guide](docs/API.md)');
});

test.each(['react', 'api'])('a %s README stays a short, example-first page', (frontend) => {
	const plan = compileStarterFeatures(
		fixtureLayers(
			parseFixtureArgs([
				`--frontend=${frontend}`,
				'--tenancy=rls',
				'--scim',
				'--billing',
				'--webhooks',
				'--registration',
				'--passkeys',
				'--yes',
			]),
		),
	);

	const readme = renderReadme('app', plan);

	expect(readme.split(/\s+/).length).toBeLessThan(1800);
	expect(readme.indexOf('## A first resource')).toBeLessThan(readme.indexOf('## Layout'));
});

test('a workspace app says how people get in', () => {
	const rls = compileStarterFeatures(
		fixtureLayers(parseFixtureArgs(['--frontend=react', '--tenancy=rls', '--yes'])),
	);

	const plain = compileStarterFeatures(
		fixtureLayers(parseFixtureArgs(['--frontend=react', '--yes'])),
	);

	const guide = 'https://github.com/EyK-26/strata/blob/main/docs/workspace-members.md';

	expect(renderReadme('app', rls)).toContain('`/invitation`');
	expect(renderReadme('app', rls)).toContain(guide);
	expect(renderReadme('app', rls)).toContain('an invitation link still registers its address');
	expect(renderAgentInstructions('app', rls)).toContain(guide);
	expect(renderAgentInstructions('app', rls)).toContain('with a role only if it is a member');
	expect(renderApiDocs('app', rls)).toContain('the query of an invitation link');

	for (const render of [renderReadme, renderAgentInstructions, renderApiDocs]) {
		expect(render('app', plain)).not.toContain('invitation');
	}
});
