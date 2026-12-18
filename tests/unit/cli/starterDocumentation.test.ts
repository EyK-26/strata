import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan';
import { renderApiDocs } from '../../../packages/strata-starter/src/renderDocumentation';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture';

test('the API reference lists the GitHub and OIDC sign-in routes a React app serves', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(parseFixtureArgs(['--frontend=react', '--oauth-github', '--oidc', '--yes'])),
	);

	const docs = renderApiDocs('app', plan);

	for (const route of [
		'`/auth/github`',
		'`/auth/github/callback`',
		'`/auth/oidc`',
		'`/auth/oidc/callback`',
	]) {
		expect(docs).toContain(`| \`GET\` | ${route} |`);
	}
});
