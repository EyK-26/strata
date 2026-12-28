import { expect, test } from 'bun:test';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { renderAgentInstructions } from '../../../packages/create-strata/src/renderAgentInstructions';
import { renderReadme } from '../../../packages/create-strata/src/renderDocumentation';

test('a React README points at the account guidance AGENTS.md links to', () => {
	const plan = decide(parseFlags(['--frontend=react', '--workspaces', '--api-tokens', '--yes']));

	const readme = renderReadme('app', plan);

	const agents = renderAgentInstructions('app', plan);

	expect(readme).toContain('## Accounts and sign-in');
	expect(agents).toContain('identity-only policy on account routes such as invitation acceptance');
	expect(agents).toContain('(README.md#accounts-and-sign-in)');
});

test('an API README says where its account routes are listed and described', () => {
	const readme = renderReadme('app', decide({ frontend: 'api' }));

	expect(readme).toContain('`bun strata route:list` lists the account routes.');
	expect(readme).toContain('https://github.com/EyK-26/strata/blob/main/docs/auth.md');
});

test.each(['react', 'api'])('a %s README stays a short, example-first page', (frontend) => {
	const plan = decide(
		parseFlags([
			`--frontend=${frontend}`,
			'--workspaces',
			'--scim',
			'--billing',
			'--webhooks',
			'--registration',
			'--passkeys',
			'--yes',
		]),
	);

	const readme = renderReadme('app', plan);

	expect(readme.split(/\s+/).length).toBeLessThan(1800);
	expect(readme.indexOf('## A first resource')).toBeLessThan(readme.indexOf('## Layout'));
});

test('a workspace app says how people get in', () => {
	const rls = decide(parseFlags(['--frontend=react', '--workspaces', '--yes']));

	const plain = decide(parseFlags(['--frontend=react', '--yes']));

	const guide = 'https://github.com/EyK-26/strata/blob/main/docs/workspace-members.md';

	expect(renderReadme('app', rls)).toContain('`/invitation`');
	expect(renderReadme('app', rls)).toContain(guide);
	expect(renderReadme('app', rls)).toContain('an invitation link still registers its address');
	expect(renderAgentInstructions('app', rls)).toContain(guide);
	expect(renderAgentInstructions('app', rls)).toContain('with a role only if it is a member');

	for (const render of [renderReadme, renderAgentInstructions]) {
		expect(render('app', plain)).not.toContain('invitation');
	}
});

test('the Compose steps grant a workspace app its operations login before it starts', () => {
	const steps = (workspaces: boolean) =>
		renderReadme(
			'app',
			decide(parseFlags([...(workspaces ? ['--workspaces'] : []), '--queue=redis', '--yes'])),
		);

	const rls = steps(true);

	const link = 'database-roles.md#grant-the-operations-login';

	const [dockerRun = '', compose = ''] = rls.split('To run it against the Compose services');

	// The plain `docker run` steps name the grant too.
	expect(dockerRun).toContain(link);
	expect(compose).toContain('docker compose exec postgres psql -U postgres -d app`');
	expect(compose.indexOf(link)).toBeGreaterThan(compose.indexOf('--profile prod run --rm migrate'));
	expect(compose.indexOf(link)).toBeLessThan(compose.indexOf('--profile prod up -d app queue'));
	expect(steps(false)).not.toContain('#grant-the-operations-login');
});
