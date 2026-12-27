import { expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseForESLint } from 'eslint-parser-oxc';
import { createElement, Fragment, type FunctionComponent, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { translate, type Values } from '#core/language/translate';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/create-strata/src/generate.ts';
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
async function pages(args: string[], name: string, more: string[] = []) {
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
			...more,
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

/** A generated page as markup, with plain elements for the framework's parts. */
function pageMarkup(source: string) {
	const body = new Bun.Transpiler({
		loader: 'tsx',
		tsconfig: { compilerOptions: { jsx: 'react' } },
	})
		.transformSync(source.replace(/^import .*$/gm, ''))
		.replace('export default function', 'return function');

	const passThrough = ({ children }: { children?: ReactNode }) =>
		createElement('div', {}, children);

	const Page = new Function('React', 'Form', 'useForm', 'useLanguage', 'AuthCard', 'Field', body)(
		{ createElement, Fragment },
		passThrough,
		() => ({ errors: {} }),
		() => ({ t: (text: string, values?: Values) => translate({}, text, values) }),
		passThrough,
		({ hint }: { hint?: string }) => createElement('small', {}, hint),
	) as FunctionComponent<Record<string, unknown>>;

	return (props: Record<string, unknown>) =>
		renderToStaticMarkup(createElement(Page, { workspace: 'acme', ...props }));
}

test('the invitation page asks to verify only where the application verifies addresses', async () => {
	const { 'pages/auth/invitation.tsx': source = '' } = await pages(EVERYTHING, 'full-app');

	const render = pageMarkup(source);

	const unverified = { state: 'unverified', email: 'bob@example.test' };

	expect(render({ ...unverified, emailVerification: true })).toContain('/email/verify');

	const never = render({ ...unverified, emailVerification: false });

	// The link of the invitation mail verifies an address either way.
	expect(never).toContain('open the link in your invitation mail');
	expect(never).toContain('sign out and open it again');
	expect(never).not.toContain('/email/verify');

	const stranger = {
		state: 'signed-out',
		email: 'bob@example.test',
		create: '/register?invitation=1',
	};

	expect(render({ ...stranger, registered: false })).toContain('/register?invitation=1');

	const taken = render({ ...stranger, registered: true });

	expect(taken).toContain('already an account for bob@example.test');
	expect(taken).toContain('/forgot-password');
	expect(taken).not.toContain('/register');
	// Where single sign-on is required there is neither an account to create nor a password.
	const sso = render({ state: 'signed-out', email: 'bob@example.test' });

	expect(sso).toContain('Sign in as bob@example.test');
	expect(sso).not.toContain('Create account');
	expect(
		render({ state: 'signed-out', email: 'bob@example.test', registered: true }),
	).not.toContain('/forgot-password');
	expect(render({ state: 'signed-out' })).toContain('No open invitation');
	// The mail may have expired or been withdrawn: the address is not the only explanation.
	expect(render({ state: 'none', email: 'bob@example.test' })).toContain('ask for a new one');
});

test('the account pages show an invited address and what a password needs', async () => {
	const files = await pages(EVERYTHING, 'full-app');

	const register = pageMarkup(files['pages/auth/register.tsx'] ?? '');

	expect(register({ email: 'bob@example.test' })).toContain('bob@example.test');

	const verify = pageMarkup(files['pages/auth/verify-email.tsx'] ?? '');

	expect(verify({ otherAccount: true })).toContain('another account');
	expect(verify({})).toContain('Resend link');

	for (const page of ['register', 'reset-password']) {
		const markup = pageMarkup(files[`pages/auth/${page}.tsx`] ?? '')({});

		expect(markup).toContain('At least 8 characters');
	}
});

test('an account without a password is shown no form that asks for one', async () => {
	const { 'pages/auth/account.tsx': source = '' } = await pages(EVERYTHING, 'full-app');

	const render = pageMarkup(source);

	const account = { name: 'Bob', email: 'bob@example.test', mfa: true };

	const provider = render({ ...account, hasPassword: false });

	expect(provider).toContain('You sign in through a provider');
	expect(provider).toContain('/account/mfa');
	expect(provider).not.toContain('Change password');
	expect(render({ ...account, hasPassword: true, mfa: false })).not.toContain('/account/mfa');
});

test('a field puts its hint and its error on lines of their own', async () => {
	const { 'components/field.tsx': field = '' } = await pages(EVERYTHING, 'full-app', [
		'components/field.tsx',
	]);

	expect(field).toContain('<div id={shown}');
	expect(field).not.toContain('<span');
});

/** Words a page shows that no `t()` looks up: an application in another language keeps them. */
function bareTexts(source: string): string[] {
	const found: string[] = [];

	const { ast } = parseForESLint(source, { filePath: 'page.tsx', range: true });

	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			node.forEach(visit);

			return;
		}

		if (typeof node !== 'object' || node === null) {
			return;
		}

		const { type, value, name, openingElement } = node as {
			type?: string;
			value?: unknown;
			name?: unknown;
			openingElement?: { name?: { name?: unknown } };
		};

		// What stands in `<code>` is a path or a value, in any language.
		if (type === 'JSXElement' && openingElement?.name?.name === 'code') {
			return;
		}

		if (type === 'JSXAttribute') {
			const attribute = String((name as { name?: unknown }).name);

			// The parser gives a quoted value as written; a `{...}` one is walked like any other.
			const written = (value as { type?: string } | null)?.type;

			if (written === 'JSXExpressionContainer') {
				visit(value);
			} else if (written && /^(title|label|hint|aria-label)$/.test(attribute)) {
				found.push(source.slice(...(value as { range: [number, number] }).range));
			}

			return;
		}

		if (type === 'JSXText' && /[A-Za-z]/.test(String(value))) {
			found.push(String(value).trim());
		}

		for (const [key, child] of Object.entries(node)) {
			if (key !== 'parent' && key !== 'tokens') {
				visit(child);
			}
		}
	};

	visit(ast);

	return found;
}

test('every text a generated page shows a visitor goes through t()', async () => {
	const files = await pages(EVERYTHING, 'full-app', ['pages/home.tsx', 'pages/errors/error.tsx']);

	// The home page's notes to the developer are there to be replaced.
	const notes =
		/^(Edit|and|to restyle|Auth stack|Add routes|in|\.|Health check|API token|with email)/;

	expect(
		Object.entries(files).flatMap(([path, source]) =>
			bareTexts(source)
				.filter((text) => path !== 'pages/home.tsx' || !notes.test(text))
				// The header shows the project's name.
				.filter((text) => text !== 'app')
				.map((text) => `${path}: ${text}`),
		),
	).toEqual([]);
});

test('every configuration gets the same account pages and layout', async () => {
	const plain = await pages(['--frontend=react'], 'plain-app');

	// A workspace application adds the page its invitation mail links to, and its members' page.
	const {
		'pages/auth/invitation.tsx': invitation,
		'pages/auth/members.tsx': members,
		...everything
	} = await pages(EVERYTHING, 'full-app');

	expect(invitation).toContain('useForm("auth.acceptInvitation"');
	expect(members).toContain('useForm("auth.members"');
	expect(everything).toEqual(plain);
	expect(Object.keys(plain)).toHaveLength(12);

	const login = plain['pages/auth/login.tsx'] ?? '';

	// What differs between the configurations arrives as the data of the page.
	for (const flag of ['registrationEnabled', 'passkeys', 'providers', 'enterpriseSsoRequired']) {
		expect(login).toMatch(new RegExp(`\\b${flag}\\b`));
	}

	expect(login).toContain('<script defer src="/_strata/passkeys.js"></script>');
});
