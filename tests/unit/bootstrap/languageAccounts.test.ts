/** The account, settings and members pages, the account API, the mails and the passkey panel. */
import { describe, expect, spyOn, test } from 'bun:test';

import { createAccountInvitations } from '#bootstrap/auth/accountInvitations';
import { createAccountMail } from '#bootstrap/auth/accountMail';
import type { AccountViews } from '#bootstrap/auth/accountPageController';
import {
	assertNewPassword,
	newPasswordRule,
	passwordProofRule,
} from '#bootstrap/auth/accountPassword';
import { AccountSettingsController } from '#bootstrap/auth/accountSettingsController';
import { AccountWebController } from '#bootstrap/auth/accountWebController';
import { SingleSignOnController } from '#bootstrap/auth/enterpriseHttp';
import { createAccountMailDispatcher } from '#bootstrap/auth/mailDispatcher';
import { passkeyBrowserScript } from '#bootstrap/auth/passkeyBrowserScript';
import type { BusinessRouteHandler } from '#bootstrap/persistenceContracts';
import { createWorkspaceService } from '#bootstrap/workspaceService';
import { runWithEstablishedAuth } from '#core/auth/authReader';
import { createTokenAbilityChecker } from '#core/auth/tokenAbilityChecker';
import { DB } from '#core/database/model';
import { type HttpError, ValidationError } from '#core/errors/http';
import { pullFlash } from '#core/http/flashSession';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { setLanguages } from '#core/language/language';
import type { FrameworkText } from '#core/language/translate';
import type { MailMessage } from '#core/mail/mailer';
import {
	createOAuthState,
	createSamlStateCookie,
	sealOAuthPkceCookie,
	sealOidcPkceCookie,
} from '#core/security/oauthState';

import { accountAccessOver } from '../../helpers/accountAccessOver';
import { authControllerPorts } from '../../helpers/authControllerPorts.ts';
import { expectMarked, markedLanguage, useMarkedLanguage } from '../../helpers/markedLanguage.ts';

const SECRET = 'language-accounts-secret-of-sufficient-length';

const flash = { cookieName: 'flash', secret: SECRET, production: false };

const marked = (text: FrameworkText) => `[[${text}]]`;

interface Page {
	readonly data: Record<string, unknown>;
	readonly title: string;
	readonly errors: Record<string, string[]>;
}

const views: AccountViews = {
	async render(_name, data, options) {
		return Response.json(
			{
				data,
				title: (options?.layout as { title?: string } | undefined)?.title,
				errors: options?.form?.errors ?? {},
			},
			{ status: options?.status ?? 200 },
		);
	},
};

const user = { id: 8, authVersion: 1, isActive: true, email: 'member@example.test' };

const ports = {
	...authControllerPorts,
	auth: {
		user: async () => user,
		requireUser: async () => user,
		resolveWithSource: async () => ({ user, credentialSource: 'session' }),
	},
} as never as Parameters<BusinessRouteHandler>[1];

const accounts = {
	directory: () => ({ findByIdOrThrow: async () => ({ password: 'hash' }) }),
};

const get = (path: string) => new Request(`https://app.example.test${path}`);

const post = (path: string, fields: Record<string, string> = {}) =>
	new Request(get(path), { method: 'POST', body: new URLSearchParams(fields) });

const credentials = {
	name: 'Ada',
	email: 'ada@example.test',
	password: 'A-long-enough-password-1',
};

async function shownBy(response: Response | Promise<Response>): Promise<Page> {
	return (await (await response).json()) as Page;
}

/** The title and every message of a shown page, each looked up once. */
async function expectPage(
	response: Response | Promise<Response>,
	title: FrameworkText,
	...errors: FrameworkText[]
) {
	const page = await shownBy(response);

	expect(page.title).toBe(marked(title));
	expect(Object.values(page.errors).flat()).toEqual(errors.map(marked));

	return page;
}

async function flashed(response: Response | Promise<Response>): Promise<string> {
	const cookie = (await response).headers
		.getSetCookie()
		.find((value) => value.startsWith('flash='));

	const request = new Request('https://app.example.test', {
		headers: { cookie: cookie?.split(';')[0] ?? '' },
	});

	return pullFlash(request, flash)?.message ?? '';
}

function webController(
	workflows: Record<string, unknown>,
	{ sso = false, providers = true, registration = true } = {},
) {
	return new AccountWebController(
		{
			config: {
				appUrl: 'https://app.example.test',
				registrationEnabled: registration,
				enterpriseSsoRequired: () => sso,
				enterpriseLoginAllowed: () => providers,
				oauthEnabled: true,
				github: { clientId: 'client', clientSecret: 'secret' },
				signatureSecret: SECRET,
			},
			flash,
			intendedUrl: { cookieName: 'intended', ttlSeconds: 60, production: false },
			accounts,
			workflows: {
				registration: async () => ({}),
				linkedInvitation: async () => undefined,
				workspaceInvitationState: async () => 'member',
				...workflows,
			},
		} as never,
		views,
		{ github: true, oidc: true, saml: true, emailVerification: true },
	);
}

describe('account pages', () => {
	useMarkedLanguage();

	test('the sign-in page: providers, a failed provider, a missing one and a wrong password', async () => {
		const web = webController({ signInBrowser: async () => ({ status: 'denied' }) });

		const login = await expectPage(
			web.showLogin(get('/login?sso_error=1'), ports),
			'Sign in',
			'Sign-in did not complete. Try again or contact your administrator.',
		);

		const labels = (login.data.providers as { label: string }[]).map(({ label }) => label);

		expect(labels).toEqual([
			'[[Sign in with GitHub]]',
			'[[Sign in with OIDC]]',
			'[[Sign in with SAML]]',
		]);
		await expectPage(
			webController({}, { sso: true, providers: false }).showLogin(get('/login'), ports),
			'Sign in',
			'Enterprise sign-in is unavailable at this address. Use your workspace sign-in URL or contact your administrator.',
		);
		await expectPage(
			web.login(post('/login', credentials), ports),
			'Sign in',
			'These credentials do not match our records.',
		);
	});
});

describe('the account and members pages', () => {
	useMarkedLanguage();

	const settings = (workflows: Record<string, unknown>) =>
		new AccountSettingsController({ workflows: workflows as never, flash, accounts }, views, {
			emailVerification: true,
		});

	const email = { email: 'new@example.test', current_password: 'secret' };

	test('the settings page: refusals and what a change of address says', async () => {
		const throttled = new Response(null, { status: 429 });

		await expectPage(settings({}).showAccount(get('/account'), ports), 'Account');

		for (const [status, message] of [
			['incorrect', 'That password is not correct.'],
			['duplicate', 'The address is already in use.'],
			['refused', 'Too many attempts. Try again later.'],
		] as const) {
			await expectPage(
				settings({ changeEmail: async () => ({ status, response: throttled }) }).changeEmail(
					post('/account/email', email),
					ports,
				),
				'Account',
				message,
			);
		}

		for (const address of ['new@example.test', user.email]) {
			const message = await flashed(
				settings({ changeEmail: async () => ({ status: 'pending' }) }).changeEmail(
					post('/account/email', { ...email, email: address }),
					ports,
				),
			);

			expectMarked(message);
			expect(message).toContain(address);
		}

		for (const [status, message] of [
			['unchanged', 'That is your address already.'],
			['changed', 'Your email is changed. Sign in with it.'],
		] as const) {
			expect(
				await flashed(
					settings({ changeEmail: async () => ({ status }) }).changeEmail(
						post('/account/email', email),
						ports,
					),
				),
			).toBe(marked(message));
		}

		expect(
			await flashed(
				settings({ changeName: async () => {} }).changeName(
					post('/account', { name: 'Ada' }),
					ports,
				),
			),
		).toBe(marked('Your name is saved.'));
		expect(
			await flashed(
				settings({ changePassword: async () => ({ status: 'changed' }) }).changePassword(
					post('/account/password', {
						current_password: 'secret',
						password: credentials.password,
					}),
					ports,
				),
			),
		).toBe(marked('Your password is changed. Sign in with it.'));
	});
});

async function refusal(response: Response | Promise<Response>, status: number): Promise<string> {
	const answer = await response;

	expect(answer.status).toBe(status);

	return ((await answer.json()) as { error: string }).error;
}

describe('the account API', () => {
	useMarkedLanguage();

	test('single sign-on names its provider', async () => {
		const stateOptions = { secret: SECRET, cookieName: 'state', production: false };

		let outcome: unknown = { status: 'not-provisioned' };

		let profile: unknown = {};

		let started = false;

		const provider = {
			authorizationUrl: async () => {
				throw new Error('down');
			},
			consumePost: async () => null,
			createAuthorization: async () => {
				started = true;
				throw new Error('down');
			},
			exchangeCode: async () => {
				if (!profile) {
					throw new Error('refused');
				}

				return profile;
			},
		};

		const controller = new SingleSignOnController({
			config: {
				oauthEnabled: true,
				github: {
					clientId: 'client',
					clientSecret: 'secret',
					production: false,
					userAgent: 'test',
				},
				oauth: stateOptions,
				enterpriseSsoRequired: () => false,
			},
			events: { record: () => {} },
			workflows: { completeSsoLogin: async () => outcome },
			oidc: () => ({ provider, stateOptions }),
			saml: () => ({ provider, stateOptions }),
		} as never);

		const callback = (seal: typeof sealOidcPkceCookie) => {
			const { state } = createOAuthState(stateOptions);

			const value = 'v'.repeat(43);

			const cookie = seal({ state, nonce: value, codeVerifier: value }, stateOptions);

			return new Request(`https://app.example.test/callback?code=c&state=${state}`, {
				headers: { cookie: cookie.split(';')[0] ?? '' },
			});
		};

		const oidc = () => controller.completeOidc(callback(sealOidcPkceCookie), ports);

		const incomplete = 'Sign-in did not complete. Try again or contact your administrator.';

		expect(await refusal(oidc(), 403)).toBe('[[OIDC user is not provisioned.]]');
		outcome = { status: 'unavailable' };
		expect(await refusal(oidc(), 500)).toBe(marked(incomplete));
		outcome = { status: 'denied' };
		expect(await refusal(oidc(), 403)).toBe(marked('Account unavailable.'));
		profile = null;
		expect(await refusal(oidc(), 400)).toBe('[[Invalid OIDC response.]]');
		expect(await refusal(controller.completeOidc(get('/callback'), ports), 403)).toBe(
			'[[Invalid OIDC state.]]',
		);
		const sealed = callback(sealOidcPkceCookie);

		const cancelled = new Request(`${sealed.url}&error=cancel`, { headers: sealed.headers });

		expect(await refusal(controller.completeOidc(cancelled, ports), 400)).toBe(marked(incomplete));
		expect(await refusal(controller.startOidc(get('/auth/oidc'), ports), 503)).toBe(
			'[[OIDC sign-in is unavailable.]]',
		);
		expect(started).toBe(true);
		expect(await refusal(controller.startSaml(get('/auth/saml'), ports), 503)).toBe(
			'[[SAML sign-in is unavailable.]]',
		);
		expect(await refusal(controller.completeSaml(post('/auth/saml/acs'), ports), 403)).toBe(
			'[[Invalid SAML state.]]',
		);

		const saml = createSamlStateCookie(stateOptions);

		const assertion = new Request(post('/auth/saml/acs', { RelayState: saml.state }), {
			headers: {
				cookie: saml.cookie.split(';')[0] ?? '',
				'content-type': 'application/x-www-form-urlencoded',
			},
		});

		expect(await refusal(controller.completeSaml(assertion, ports), 400)).toBe(
			'[[Invalid SAML response.]]',
		);
		expect(await refusal(controller.completeGitHub(get('/callback'), ports), 403)).toBe(
			'[[Invalid GitHub state.]]',
		);

		const exchange = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));

		try {
			expect(
				await refusal(controller.completeGitHub(callback(sealOAuthPkceCookie), ports), 400),
			).toBe('[[Invalid GitHub response.]]');
		} finally {
			exchange.mockRestore();
		}
	});
});

describe('passwords', () => {
	useMarkedLanguage();

	test('each refusal of a password names the field in the language', () => {
		const field = '<<password>>';

		for (const [rule, value, message] of [
			[newPasswordRule, undefined, `[["${field}" is required.]]`],
			[newPasswordRule, '', `[["${field}" is required.]]`],
			[newPasswordRule, 1, `[["${field}" must be a string.]]`],
			[newPasswordRule, 'a\0b', `[["${field}" must not contain a NUL character.]]`],
			[newPasswordRule, '\uD800', `[["${field}" must be well-formed Unicode.]]`],
			[newPasswordRule, 'short', '[[Use at least 8 characters.]]'],
			[passwordProofRule, 'x'.repeat(2000), `[["${field}" must be at most 1024 characters.]]`],
		] as const) {
			expect(rule(value, field, {})).toBe(message);
		}

		// A text without values is English until it leaves, where it is looked up.
		expect(newPasswordRule('x'.repeat(300), 'password', {})).toBe('Use a shorter password.');

		let refused: unknown;

		try {
			assertNewPassword('');
		} catch (error) {
			refused = (error as ValidationError).details;
		}

		expect(refused).toMatchObject({ password: [expect.stringContaining('<<password>>')] });
	});

	test('an account without an address has none to verify', async () => {
		const identity = accountAccessOver(() => ({ is_active: true, auth_version: 1, email: '' }));

		const { methods } = createAccountMail(
			{ config: {} } as never,
			{} as never,
			{} as never,
			identity,
		);

		await expect(
			methods.sendVerification(
				ports as never,
				post('/email/verify'),
				{ id: 4, authVersion: 1 },
				{ link: '/email/verify' },
			),
		).rejects.toThrow('Account changed. Sign in again.');
	});

	test('the API reset flow names the field too', async () => {
		const methods = createAccountMail(
			{
				config: { enterpriseSsoRequired: () => false },
				credentialAdmission: async () => undefined,
				events: { record: () => {} },
			} as never,
			{} as never,
			{} as never,
			{} as never,
		).methods;

		const outcome = await methods.resetPassword(ports as never, post('/reset'), {
			email: null,
			password: '',
		});

		expect(outcome).toMatchObject({ status: 'invalid-password' });
		expect((outcome as { message: string }).message).toContain('<<password>>');
	});
});

function accountMail(sent: MailMessage[], delivered: () => void) {
	const logger = { error: () => {}, warn: () => {} };

	return createAccountMail(
		{
			accounts: {
				directory: () => ({ findByEmail: async () => ({ id: 4 }) }),
				runWithLockedAuthUser: async (
					child: object,
					_id: number,
					work: (account: unknown, child: object) => unknown,
				) => work({ id: 4, is_active: true, email: credentials.email }, child),
			},
			config: {
				appUrl: 'https://app.example.test',
				enterpriseSsoRequired: () => false,
				links: {},
				signatureSecret: SECRET,
				tokenPepper: SECRET,
			},
			credentialAdmission: async () => undefined,
			dispatchAccountMail: createAccountMailDispatcher(
				async (_context, work) => work({} as never),
				logger,
			),
			mail: {
				send: async (message: MailMessage) => {
					sent.push(message);
					delivered();
				},
			},
		} as never,
		{} as never,
		{} as never,
		{ runAuthWrite: async () => undefined } as never,
	);
}

describe('mails', () => {
	test('a reset mail, sent after the response, is in the language of its request', async () => {
		setLanguages({ files: [markedLanguage], vary: [] });

		try {
			const sent: MailMessage[] = [];

			const delivery = Promise.withResolvers<void>();

			const mail = accountMail(sent, delivery.resolve);

			const answered = await runWithRequestMeta({ language: markedLanguage } as never, () =>
				mail.methods.requestPasswordReset(ports as never, post('/forgot'), credentials.email, {
					link: '/reset-password',
				}),
			);

			expect(answered).toEqual({ status: 'accepted' });
			expect(sent).toEqual([]);
			await delivery.promise;
			expect(sent[0]?.subject).toBe('[[Reset your password]]');
			expect(sent[0]?.body).toStartWith('[[Reset your password]]\n\nhttps://');

			const verification = await runWithRequestMeta({ language: markedLanguage } as never, () =>
				mail.prepareVerificationMail(ports as never, credentials.email, '/email/verify', 4),
			);

			expect(verification.subject).toBe('[[Verify your email]]');
			expect(verification.body).toContain(
				'[[Sign in to your account first, then use this link.]]\n\nhttps://',
			);
		} finally {
			setLanguages();
		}
	});

	test('a notice to a taken address is in the language of the request', async () => {
		setLanguages({ files: [markedLanguage], vary: [] });

		try {
			const mail = accountMail([], () => {});

			const notice = await runWithRequestMeta({ language: markedLanguage } as never, () =>
				mail.prepareRegistrationNotice(ports as never, credentials.email),
			);

			expect(notice.subject).toBe('[[You already have an account]]');

			const [subject, tried, next] = notice.body.trim().split('\n\n');

			expect(subject).toBe(notice.subject);
			expectMarked(tried);
			expectMarked(next);
			expect(next).toContain('https://app.example.test.');
		} finally {
			setLanguages();
		}
	});

	describe('an invitation', () => {
		useMarkedLanguage();

		for (const [name, sso, linkToPage, lines] of [
			['with a page', false, true, 1],
			['without pages', false, false, 2],
			['where single sign-on is required', true, false, 1],
		] as const) {
			test(name, async () => {
				const sent: MailMessage[] = [];

				const effects: Promise<void>[] = [];

				const invitations = createAccountInvitations(
					{
						accounts: {
							emailIdentifier: (email: string) => email,
							storedEmailColumns: (email: string) => ({ email }),
						},
						config: { enterpriseSsoRequired: () => sso, links: {}, signatureSecret: SECRET },
						mail: { send: async (message: MailMessage) => void sent.push(message) },
						workspaceOrigin: async () => new URL('https://acme.example.test'),
					} as never,
					{} as never,
					{} as never,
					{} as never,
				);

				await invitations.changeWorkspaceMembership(
					{
						database: {
							afterCommit: (work: () => Promise<void>) => effects.push(work()),
							execute: async ({ text }: { text: string }) =>
								text.startsWith('SELECT role')
									? [{ role: 'owner' }]
									: text.includes('RETURNING')
										? [{ id: 'invitation' }]
										: [],
						},
						established: { workspace: { id: 3, slug: 'acme' } },
					} as never,
					{ id: 1, authVersion: 0, isActive: true, mfaEnabled: true, emailVerifiedAt: new Date() },
					{ action: 'invite', email: 'new@example.test', role: 'member' },
					{ linkToPage },
				);
				await Promise.all(effects);

				const [message] = sent;

				expectMarked(message?.subject);

				const body = message?.body ?? '';

				expect(body).toStartWith(
					'[[You have been invited to a workspace]]\n\n[[You can join the workspace "acme".]] [[',
				);
				// Each text of the body is a marked one, and each was looked up once.
				expect(body.match(/\[\[/g)).toHaveLength(2 + lines);
				expect(body).not.toContain('[[[[');
				expect(body).toContain('7');
			});
		}
	});
});

describe('the workspace service', () => {
	useMarkedLanguage();

	const service = createWorkspaceService({
		workspaces: true,
		appUrl: 'https://app.example.test',
		selection: undefined,
		emailVerification: false,
		storedColumns: undefined,
	});

	const create = (slug: string) =>
		runWithEstablishedAuth(get('/'), { user, credentialSource: 'session' }, () =>
			runWithRequestMeta({ request: get('/') } as never, () => service.create({ slug })),
		);

	test('its refusals say what was wrong', async () => {
		const refused = await create('No Slug').catch((error: ValidationError) => error);

		expect(refused).toBeInstanceOf(ValidationError);
		// The summary is looked up where the error is answered, the field's text already is.
		expect((refused as ValidationError).message).toBe('The given data was invalid.');
		expect((refused as ValidationError & { details: { slug: string[] } }).details.slug[0]).toBe(
			marked('Use 1 to 63 lowercase letters, digits and inner hyphens, and not a reserved name.'),
		);

		const transaction = spyOn(DB, 'transaction').mockResolvedValue([{ id: 0 }] as never);

		try {
			const limited = await create('acme').catch((error: HttpError) => error);

			expect((limited as HttpError).message).toBe('[[An account can own 10 workspaces.]]');
		} finally {
			transaction.mockRestore();
		}
	});
});

interface FakeNode {
	textContent?: string;
	readonly children: (FakeNode | string)[];
	readonly [key: string]: unknown;
}

/** Runs the panel's script against just enough of a browser, and returns every word it showed. */
async function panelWords(
	script: string,
	mode: 'login' | 'manage',
	dataset: Record<string, string> = {},
	devices: unknown[] | Error = [],
	refused?: { readonly code?: string },
): Promise<string[]> {
	const node = (): FakeNode => {
		const children: (FakeNode | string)[] = [];

		const self = {
			children,
			append: (...added: (FakeNode | string)[]) => void children.push(...added),
			setAttribute: () => {},
			replaceChildren: () => {},
			addEventListener: () => {},
			querySelector: (selector: string) =>
				selector === '[role=status]' ? status : mode === 'manage' ? node() : null,
		};

		return self;
	};

	const status = node();

	const panel = { ...node(), dataset: { passkeys: mode, ...dataset } };

	const words: string[] = [];

	const collect = (parent: FakeNode) => {
		for (const child of parent.children) {
			if (typeof child === 'string') {
				words.push(child);
			} else {
				collect(child);
			}
		}
	};

	new Function('document', 'window', 'fetch', 'Option', script)(
		{ querySelector: () => panel, createElement: node },
		{ PublicKeyCredential: { parseCreationOptionsFromJSON: 1, parseRequestOptionsFromJSON: 1 } },
		async () => {
			if (devices instanceof Error) {
				throw devices;
			}

			return { ok: !refused, json: async () => refused ?? { devices } };
		},
		class {},
	);
	await Bun.sleep(0);
	collect(panel);

	if (status.textContent) {
		words.push(status.textContent);
	}

	return words;
}

describe('a route guarded by an ability', () => {
	useMarkedLanguage();

	test('its refusal names the ability in the language', () => {
		expect(() =>
			createTokenAbilityChecker().requireAbility({ ...user, abilities: [] }, 'workspace:manage'),
		).toThrow('[[Missing ability: workspace:manage]]');
	});
});

describe('the passkey panel', () => {
	useMarkedLanguage();

	test('speaks the language of the request, and a data attribute wins', async () => {
		const script = passkeyBrowserScript();

		for (const [mode, devices, count] of [
			['login', [], 4],
			['manage', [], 10],
			['manage', [{ id: '1', name: 'Phone' }], 10],
			['manage', new Error('offline'), 10],
		] as const) {
			const words = await panelWords(script, mode, {}, devices as unknown[] | Error);

			expect(words).toHaveLength(count);
			expect(words[0]).toBe(marked(mode === 'manage' ? 'Manage passkeys' : 'Use a passkey'));

			for (const word of words) {
				expectMarked(word.replace(/: 1$/, ''));
			}
		}

		const own = await panelWords(script, 'login', { title: 'Mine', login: 'Go' });

		expect(own).toContain('Mine');
		expect(own).toContain('Go');
		// Every name the script asks for has a word, the ones shown later too.
		const asked = [...script.matchAll(/say\("(\w+)"(?:,"(\w+)")?\)/g)].map(
			([, name, word]) => word ?? name,
		);

		const given = JSON.parse(script.slice('const words = '.length, script.indexOf(';\n')));

		expect(Object.keys(given)).toEqual(expect.arrayContaining(asked as string[]));
		Object.values(given).forEach(expectMarked);
	});

	test('asks to verify the address only for the refusal about it', async () => {
		const script = passkeyBrowserScript();

		const failed = marked(
			'Passkey request failed. Check your credentials or use password recovery.',
		);

		for (const [refused, said] of [
			[{ code: 'email_unverified' }, marked('Verify your email before managing passkeys.')],
			[{ code: 'internal_error' }, failed],
			[{}, failed],
		] as const) {
			expect((await panelWords(script, 'manage', {}, [], refused)).at(-1)).toBe(said);
		}

		expect((await panelWords(script, 'manage', {}, new Error('offline'))).at(-1)).toBe(failed);
	});
});
