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
			'Layouts/App.tsx',
			...(await readdir(join(resources, 'Pages/Auth'))).map((file) => `Pages/Auth/${file}`),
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
	expect(Object.keys(plain)).toHaveLength(9);

	const login = plain['Pages/Auth/Login.tsx'] ?? '';

	for (const flag of [
		'registrationEnabled',
		'passkeysEnabled',
		'githubLogin',
		'oidcLogin',
		'samlLogin',
		'enterpriseSsoRequired',
	]) {
		expect(login).toContain(`data.${flag}`);
	}

	expect(login).toContain('<script defer src="/_strata/passkeys.js"></script>');
});
