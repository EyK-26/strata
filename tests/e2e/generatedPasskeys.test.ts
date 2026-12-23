import { expect, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';

import { generateTotp } from '@getstrata/core/security/totp';
import { SQL } from 'bun';
import type { Page } from 'playwright';

import { launchChromium } from '../../scripts/playwright-chromium';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp';

const email = 'demo@example.com';

// Browser-only declarations avoid adding DOM globals to the server test program.
declare const PublicKeyCredential: {
	parseCreationOptionsFromJSON(input: unknown): unknown;
	parseRequestOptionsFromJSON(input: unknown): unknown;
};
declare const navigator: {
	credentials: {
		create(input: unknown): Promise<{ toJSON(): unknown }>;
		get(input: unknown): Promise<{ toJSON(): unknown }>;
	};
};

for (const api of [false, true]) {
	test(
		api ? 'passkey ceremonies on API' : 'passkey ceremonies on React and RLS',
		async () => {
			const fixture = await createGeneratedSecurityApp(api ? 'none' : 'rls', [
				api ? '--frontend=api' : '--frontend=react',
				api ? '--auth=token' : '--auth=cookie-token',
				'--passkeys',
				'--no-saml',
				'--no-scim',
				'--no-metrics',
				'--no-docker',
				'--queue=sync',
				'--cache=array',
				'--mail=log',
			]);

			try {
				const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });

				const port = String(reserve.port);

				await reserve.stop(true);
				const origin = `http://localhost:${port}`;

				const cwd = fixture.app;

				await copyFile(join(cwd, '.env.example'), join(cwd, '.env'));
				const env = {
					PATH: process.env.PATH,
					HOME: process.env.HOME,
					APP_ENV: 'local',
					APP_URL: origin,
					HOST: '127.0.0.1',
					PORT: port,
					DATABASE_URL: fixture.runtimeUrl,
					APP_DATABASE_URL: fixture.runtimeUrl,
					OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
					MIGRATION_DATABASE_URL: fixture.migrationUrl,
					SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
					TOKEN_HASH_PEPPER: crypto.randomUUID(),
					FEATURE_FIELD_ENCRYPTION: 'false',
					KMS_ENCRYPTION_KEYRING: JSON.stringify({
						version: 2,
						activeKeyId: 'fixture',
						encryptionKeys: {
							fixture: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
						},
						lookupKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
					}),
					TENANCY_DRIVER: api ? 'none' : 'rls',
					OTEL_SDK_DISABLED: 'true',
				};

				const command = (...args: string[]) =>
					Bun.spawn([process.execPath, ...args], {
						cwd,
						env,
						stdout: 'inherit',
						stderr: 'inherit',
					});

				expect(
					await command('run', 'check', '--noUnusedLocals', '--noUnusedParameters').exited,
				).toBe(0);
				expect(await command('run', 'db:migrate', '--seed').exited).toBe(0);

				if (api) {
					// The demo account is verified and has no MFA. Give it the administrator
					// designation so enrollment must still precede administrator access.
					const sql = new SQL(fixture.migrationUrl);

					try {
						const designated =
							await sql`UPDATE users SET is_admin = TRUE WHERE email = ${email} RETURNING id`;

						expect(designated).toHaveLength(1);
					} finally {
						await sql.close();
					}
				}

				const server = command(join(cwd, 'node_modules/@getstrata/cli/cli.ts'), 'start');

				try {
					for (let i = 0; i < 100; i++) {
						if ((await fetch(`${origin}/health`).catch(() => null))?.ok) {
							break;
						}

						if (server.exitCode !== null) {
							throw new Error('Generated app exited');
						}

						await Bun.sleep(100);
					}

					const browser = await launchChromium();

					try {
						await exercisePasskeys(await browser.newPage(), origin, api);
					} finally {
						await browser.close();
					}
				} finally {
					server.kill();
					await server.exited;
				}
			} finally {
				await fixture.close();
			}
		},
		90000,
	);
}

async function exercisePasskeys(page: Page, origin: string, api: boolean) {
	page.setDefaultTimeout(5000);
	const cdp = await page.context().newCDPSession(page);

	await cdp.send('WebAuthn.enable');
	const addAuthenticator = () =>
		cdp.send('WebAuthn.addVirtualAuthenticator', {
			options: {
				protocol: 'ctap2',
				transport: 'internal',
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
				automaticPresenceSimulation: true,
			},
		});

	const first = await addAuthenticator();

	await page.goto(origin + (api ? '/health' : '/login'));

	const password = 'StrataDemo!ChangeMe';

	const endpoint = `${origin}/api/v1/auth/passkeys`;

	const loginEndpoint = `${endpoint}/login`;

	let token = '';

	function bearer(value: string) {
		return { authorization: `Bearer ${value}` };
	}

	function authenticatedProfile(value: string) {
		return page.request.get(`${origin}/api/v1/auth/me`, { headers: bearer(value) });
	}

	async function post(url: string, data: unknown, status = 200) {
		const csrf = api ? null : await (await page.request.get(`${origin}/api/v1/auth/csrf`)).json();

		const response = await page.request.post(url, {
			headers: {
				origin,
				...(csrf ? { 'x-csrf-token': csrf.token } : {}),
				...(token && url !== loginEndpoint ? bearer(token) : {}),
			},
			data,
		});

		if (response.status() !== status) {
			throw new Error(`${url} returned ${response.status()} (expected ${status})`);
		}

		return response.json();
	}

	async function register() {
		const options = await post(endpoint, { action: 'options' });

		return page.evaluate(async (options) => {
			const key = await navigator.credentials.create({
				publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
			});

			return key.toJSON();
		}, options);
	}

	const signed = await post(`${origin}/api/v1/auth/login`, { email, password });

	token = signed.token ?? '';
	let codes: string[] = [];

	if (api) {
		expect(token).toStartWith('strp_');
		const beforeEnrollment = await authenticatedProfile(token);

		expect(beforeEnrollment.status()).toBe(200);
		expect((await beforeEnrollment.json()).platformRole).toBe('member');
		const registration = await register();

		const payload = { action: 'register', password, name: 'Laptop', registration };

		expect((await post(endpoint, payload)).devices[0].name).toBe('Laptop');
		await post(endpoint, payload, 422);
		const mfa = `${origin}/api/v1/auth/mfa`;

		const confirmed = await page.request.post(`${origin}/api/v1/auth/confirm-password`, {
			headers: bearer(token),
			data: { password },
		});

		expect(confirmed.status()).toBe(200);
		const proven = {
			...bearer(token),
			'x-password-confirmation': (await confirmed.json()).confirmation,
		};

		const setup = await page.request.get(mfa, { headers: proven });

		expect(setup.status()).toBe(200);
		const { secret, setupToken } = await setup.json();

		const enrollment = await page.request.post(mfa, {
			headers: { ...proven, origin },
			data: { setupToken, code: generateTotp(secret) },
		});

		expect(enrollment.status()).toBe(200);
		const enrolled = await enrollment.json();

		codes = enrolled.recoveryCodes;
		expect(codes.length).toBeGreaterThan(4);
		expect(enrolled.token).toStartWith('strp_');
		expect((await authenticatedProfile(token)).status()).toBe(401);
	} else {
		await page.goto(origin);
		await page.getByLabel('Device name').fill('Laptop');
		await page.getByLabel('Current password').fill(password);
		await page.getByRole('button', { name: 'Add passkey' }).click();
		await page.getByText('Saved passkeys: 1').waitFor();
	}

	token = '';
	await page.context().clearCookies();

	if (!api) {
		await page.goto(`${origin}/login`);
		await page.getByLabel('Passkey email').fill(email);
		await page.getByRole('button', { name: 'Sign in with passkey' }).click();
		await page.waitForURL(`${origin}/`);
		await page.getByText('Saved passkeys: 1').waitFor();
		await page.context().clearCookies();
	}

	const login = { email, mode: 'token' };

	async function sign() {
		const options = await post(loginEndpoint, login);

		return page.evaluate(async (options) => {
			const key = await navigator.credentials.get({
				publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
			});

			return key.toJSON();
		}, options);
	}

	if (api) {
		await post(loginEndpoint, { ...login, assertion: await sign() }, 422);
	}

	const assertion = await sign();

	if (!api) {
		await post(loginEndpoint, { email, mode: 'session', assertion }, 422);
	}

	const issued = await post(loginEndpoint, {
		...login,
		assertion,
		mfa_code: codes[0],
	});

	expect(issued.token).toStartWith('strp_');
	await post(loginEndpoint, { ...login, assertion }, 422);
	token = issued.token;
	const profileResponse = await authenticatedProfile(token);

	expect(profileResponse.status()).toBe(200);
	const profile = await profileResponse.json();

	expect(profile.email).toBe(email);
	expect(profile.platformRole).toBe(api ? 'admin' : 'member');

	if (!api) {
		expect(profile.workspace).toEqual({
			id: 1,
			slug: 'default',
			role: 'member',
			effectiveRole: null,
		});
		await post(endpoint, { action: 'options' }, 403);
		token = '';
		await post(`${origin}/api/v1/auth/login`, { email, password });
	} else {
		await post(loginEndpoint, { ...login, assertion: await sign(), mfa_code: codes[0] }, 422);
	}

	const { devices } = await (
		await page.request.get(endpoint, {
			headers: token ? bearer(token) : {},
		})
	).json();

	expect(devices.length).toBe(1);
	const id = devices[0].id;

	await post(endpoint, { action: 'remove', id, password: 'wrong' }, 422);

	if (api) {
		await post(endpoint, { action: 'remove', id, password }, 422);
	}

	expect(
		(
			await post(endpoint, {
				action: 'rename',
				name: 'Travel',
				id,
				password,
				mfa_code: codes[1],
			})
		).devices[0].name,
	).toBe('Travel');
	await cdp.send('WebAuthn.removeVirtualAuthenticator', {
		authenticatorId: first.authenticatorId,
	});
	await addAuthenticator();
	const second = await post(endpoint, {
		action: 'register',
		name: 'Replacement',
		password,
		mfa_code: codes[2],
		registration: await register(),
	});

	expect(second.devices.length).toBe(2);
	const remaining = await post(endpoint, {
		action: 'remove',
		id,
		password,
		mfa_code: codes[3],
	});

	expect(remaining.devices.map((item: { name: string }) => item.name)).toEqual(['Replacement']);
	token = '';
	await page.context().clearCookies();
	const replacement = await post(loginEndpoint, {
		...login,
		assertion: await sign(),
		mfa_code: codes[4],
	});

	expect(replacement.token).toStartWith('strp_');
}
