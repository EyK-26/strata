import { expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

const EVERYTHING = [
	'--frontend=react',
	'--tenancy=rls',
	'--registration',
	'--api-tokens',
	'--passkeys',
	'--oidc',
	'--saml',
	'--oauth-github',
	'--scim',
];

/** The account pages and layout, with the project name the pages print normalised away. */
async function pages(args: string[], name: string) {
	const root = await mkdtemp(join(tmpdir(), 'strata-pages-'));

	const directory = join(root, name);

	try {
		generateProject({
			projectName: name,
			targetDir: directory,
			layers: fixtureLayers(parseFixtureArgs(args)),
			templateRoot: resolveTemplateRoot(),
			workspaceDependencies: true,
		});

		const resources = join(directory, 'resources/js');

		const paths = [
			'layout.tsx',
			'components/auth-form.tsx',
			'components/field.tsx',
			...(await readdir(join(resources, 'pages/auth'))).map((file) => `pages/auth/${file}`),
		].sort();

		return Object.fromEntries(
			await Promise.all(
				paths.map(async (path) => [
					path,
					(await readFile(join(resources, path), 'utf8')).replaceAll(name, 'app'),
				]),
			),
		) as Record<string, string>;
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test('every configuration gets the same account pages and layout', async () => {
	const plain = await pages(['--frontend=react'], 'plain-app');

	const everything = await pages(EVERYTHING, 'full-app');

	expect(everything).toEqual(plain);
	expect(Object.keys(plain)).toHaveLength(11);

	const login = plain['pages/auth/login.tsx'] ?? '';

	// What differs between the configurations arrives as the data of the page.
	for (const flag of ['registrationEnabled', 'passkeys', 'providers', 'enterpriseSsoRequired']) {
		expect(login).toMatch(new RegExp(`\\b${flag}\\b`));
	}

	expect(login).toContain('<script defer src="/_strata/passkeys.js"></script>');
});
