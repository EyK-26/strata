/**
 * A German visitor of an application with `src/lang/de.ts`: registration, sign-in, the mails, the
 * error page, a page that hydrates and a switch of language, all through HTTP.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { defineModel } from '#core/database/modelAuthoring';

import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { type Context, defineRoutes, get, post, redirect, view } from '../../src/bootstrap/routes';
import { useApplication } from '../../src/bootstrap/testing';
import type { TestResponse } from '../../src/bootstrap/testing/response';
import { userFields } from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { expectMarked, markedLanguage } from '../helpers/markedLanguage';
import { testDatabase } from '../helpers/testDatabase';

// Inside the repository, where pages resolve React and the framework as an application's do.
const temporary = join(import.meta.dir, '../.tmp');

mkdirSync(temporary, { recursive: true });

const root = mkdtempSync(join(temporary, 'germanVisitor-'));

const source = (path: string) => JSON.stringify(resolve(import.meta.dir, '../..', path));

const OWN_TEXT = 'Order :number is on its way.';

/** An account page that writes down what its form was refused with. */
const form = (name: string) => `import { useForm } from '@getstrata/framework/react';
export default function Page() {
	const form = useForm('${name}', {});
	return <pre id='errors'>{JSON.stringify(form.errors)}</pre>;
}
`;

const FILES: Readonly<Record<string, string>> = {
	'src/app.ts': '',
	'src/lang/de.ts': `import { markedLanguage } from ${source('tests/helpers/markedLanguage.ts')};
export default { ...markedLanguage.messages, '${OWN_TEXT}': '[[${OWN_TEXT}]]' };
`,
	'src/db/migrations/0001_framework.ts': `import { createFrameworkSchemaMigration } from ${source('src/core/database/migrations/runner.ts')};
export default createFrameworkSchemaMigration('0001_framework');
`,
	'src/db/migrations/0002_accounts.ts': `import { createAccountSchemaMigration } from ${source('src/bootstrap/auth/accountSchema.ts')};
export default createAccountSchemaMigration('0002_accounts');
`,
	'resources/js/layout.tsx': `import { useLanguage } from '@getstrata/framework/react';
import type { ReactNode } from 'react';
export default function Layout(props: { children: ReactNode; title?: string; flash?: { message: string } }) {
	const { language } = useLanguage();
	return (
		<html lang={language}>
			<head>
				<title>{props.title}</title>
			</head>
			<body>
				<p id='flash'>{props.flash?.message}</p>
				{props.children}
			</body>
		</html>
	);
}
`,
	'resources/js/pages/auth/register.tsx': form('auth.register'),
	'resources/js/pages/auth/login.tsx': form('auth.login'),
	'resources/js/pages/auth/forgot-password.tsx': form('auth.forgotPassword'),
	...Object.fromEntries(
		[
			'account',
			'reset-password',
			'verify-email',
			'mfa-challenge',
			'mfa-setup',
			'confirm-password',
		].map((name) => [
			`resources/js/pages/auth/${name}.tsx`,
			'export default function Page() {\n\treturn null;\n}\n',
		]),
	),
	'resources/js/pages/shipped.tsx': `import { useLanguage } from '@getstrata/framework/react';
export const hydrate = true;
export default function Shipped({ number }: { number: number }) {
	const { t } = useLanguage();
	return <p id='order'>{t('${OWN_TEXT}', { number })}</p>;
}
`,
};

/** Accounts without workspaces: the table has no tenant column. */
const { tenant_id: _tenant, ...fields } = userFields;

class User extends defineModel({ table: 'users', fields }) {
	static $fillable = ['name', 'email', 'password'] as const;
	static $timestamps = false;
}

const application = defineApplication({
	name: 'visit',
	frontend: 'react',
	auth: defineAuth({ model: User, guards: ['session'], registration: true }),
	language: ({ cookies }) => cookies.get('language', { signed: false }),
	routes: {
		web: defineRoutes({
			shipped: get('/shipped', async () => {
				const page: { default: (props: { number: number }) => void } = await import(
					join(root, 'resources/js/pages/shipped.tsx')
				);

				return view(page.default, { number: 7 });
			}),
			// The switch of `docs/language.md`.
			setLanguage: post('/language/:tag', ({ cookies, params }: Context) => {
				const tag = String(params.tag).slice(0, 35);

				cookies.set('language', tag, { signed: false, maxAge: 31_536_000 });

				return redirect('/shipped');
			}),
		}),
	},
});

const database = testDatabase('visit');

const environment = {
	APP_ENV: 'test',
	OTEL_SDK_DISABLED: 'true',
	APP_NAME: '',
	APP_KEY_PREFIX: '',
	SESSION_SECRET: 'visit-session-secret-of-sufficient-length',
	SIGNED_URL_SECRET: 'visit-signing-secret-of-sufficient-length',
	TOKEN_HASH_PEPPER: 'visit-token-pepper-of-sufficient-length',
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	...database.urls,
};

const GERMAN = { headers: { 'accept-language': 'de-AT' } };

/** The text of the element with `id`. */
function written(response: TestResponse, id: string): string {
	const found = response.text.match(new RegExp(`<(\\w+) id="${id}">(.*?)</\\1>`, 's'))?.[2];

	if (found === undefined) {
		throw new Error(`No ${id} in ${response.status}: ${response.text.slice(0, 500)}`);
	}

	return found
		.replaceAll('&quot;', '"')
		.replaceAll('&#x27;', "'")
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&amp;', '&');
}

const errors = (response: TestResponse): Record<string, string> =>
	JSON.parse(written(response, 'errors'));

const title = (response: TestResponse) => response.text.match(/<title>(.*?)<\/title>/)?.[1];

beforeAll(async () => {
	for (const [path, contents] of Object.entries(FILES)) {
		await mkdir(join(root, path, '..'), { recursive: true });
		await writeFile(join(root, path), contents);
	}

	await database.create();
});

afterAll(async () => {
	await database.drop();
	await rm(root, { recursive: true, force: true });
});

describe('a German visitor', () => {
	const app = useApplication({ app: application, root, environment });

	/** A mail may leave after its response; the test's timeout bounds the wait. */
	async function mailTo(address: string, subject: string) {
		const find = () =>
			app.mail.sent().find((mail) => mail.to === address && mail.subject === subject);

		while (!find()) {
			await Bun.sleep(5);
		}

		return find();
	}

	test('registers, signs in and resets a password in German', async () => {
		const page = (await app.get('/register', GERMAN)).assertOk();

		expect(page.text).toContain('<html lang="de">');
		expect(title(page)).toBe('[[Create account]]');

		const refused = await app.post(
			'/register',
			new URLSearchParams({ name: 'Gerda', email: 'nonsense', password: 'short' }),
			GERMAN,
		);

		refused.assertStatus(422);
		expectMarked(errors(refused).email);
		expect(errors(refused).email).toContain('"<<email>>"');
		expectMarked(errors(refused).password);

		await app.post(
			'/register',
			new URLSearchParams({
				name: 'Gerda',
				email: 'gerda@example.test',
				password: 'A-long-enough-password-1',
			}),
			GERMAN,
		);

		const verification = await mailTo('gerda@example.test', '[[Verify your email]]');

		expect(verification?.body).toStartWith('[[Verify your email]]');

		const wrong = await app.post(
			'/login',
			new URLSearchParams({ email: 'gerda@example.test', password: 'not the password' }),
			GERMAN,
		);

		expect(errors(wrong).form).toBe('[[These credentials do not match our records.]]');

		(
			await app.post(
				'/forgot-password',
				new URLSearchParams({ email: 'gerda@example.test' }),
				GERMAN,
			)
		).assertRedirect('/forgot-password');

		const flashed = (await app.get('/forgot-password', GERMAN)).assertOk();

		expect(written(flashed, 'flash')).toBe(
			'[[If that account exists, a reset link is on its way.]]',
		);
		expect((await mailTo('gerda@example.test', '[[Reset your password]]'))?.body).toStartWith(
			'[[Reset your password]]',
		);
	});

	test('reads the error page of an unknown address in German', async () => {
		const missing = await app.get('/nowhere', GERMAN);

		missing.assertStatus(404);
		expect(missing.text).toContain('<html lang="de">');
		expect(title(missing)).toBe('[[Not Found]]');
		expect(missing.text).toContain('[[The page you requested was not found.]]');
	});

	test('gets a page that hydrates with its language, and can switch it', async () => {
		const read = async () => {
			const page = (await app.get('/shipped', GERMAN)).assertOk();

			const state = JSON.parse(
				page.text.match(
					/<script id="strata-state" type="application\/json">(.*?)<\/script>/,
				)?.[1] ?? '',
			);

			return { page, state, order: written(page, 'order') };
		};

		const german = await read();

		expect(german.page.text).toContain('<html lang="de">');
		expect(german.order).toBe('[[Order 7 is on its way.]]');
		expect(german.state.language).toEqual({
			tag: 'de',
			messages: { ...markedLanguage.messages, [OWN_TEXT]: `[[${OWN_TEXT}]]` },
		});

		(await app.post('/language/en', undefined, GERMAN)).assertRedirect('/shipped');

		const english = await read();

		expect(english.page.text).toContain('<html lang="en">');
		expect(english.order).toBe('Order 7 is on its way.');
		expect(english.state.language).toEqual({ tag: 'en', messages: {} });

		// Neither names a language of the application, so the browser's choice holds again.
		for (const tag of ['nonsense', 'x'.repeat(5000)]) {
			(await app.post(`/language/${tag}`, undefined, GERMAN)).assertRedirect('/shipped');
			expect((await read()).order).toBe('[[Order 7 is on its way.]]');
		}
	});
});
