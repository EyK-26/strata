// A generated application, installed from the published package, serving in production behind a
// TLS edge that it does not adapt: forms are accepted from the public origin only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Browser } from 'playwright';

import { bootGeneratedApp } from '../../../scripts/generated-app';
import { launchChromium } from '../../../scripts/playwright-chromium';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../../helpers/generatedSecurityApp';

const MODULE = `import type { AppModule } from '@getstrata/framework/application';
import { defineRoutes, post } from '@getstrata/framework/routes';

const app: AppModule = {
	name: 'proxy-form',
	webRoutes: defineRoutes({
		form: post('/proxy-form/:id', async ({ request, params }) => {
			const body = await request.formData();

			return Response.json(
				{
					email: body.get('email'),
					id: params.id,
					protocol: new URL(request.url).protocol,
					origin: request.headers.get('origin'),
				},
				{ status: 422 },
			);
		}),
	}),
};

export default app;
`;

const FORM_PATH = '/proxy-form/na%C3%AFve';

let fixture: Awaited<ReturnType<typeof createGeneratedSecurityApp>>;

let app: Awaited<ReturnType<typeof bootGeneratedApp<'http'>>> | undefined;

let edge: ReturnType<typeof Bun.serve> | undefined;

let environment: Record<string, string>;

let ca: string;

let publicOrigin: string;

let host: string;

let token: string;

let cookie: string;

/** A request of a client of the TLS edge, under the name it serves. */
function throughEdge(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
	return fetch(`${edge?.url.origin}${path}`, {
		...init,
		tls: { ca },
		headers: { Host: host, ...init.headers },
		redirect: 'manual',
	});
}

function submit(origin: string | null, submitted: string | null) {
	return throughEdge(FORM_PATH, {
		method: 'POST',
		headers: { Cookie: cookie, ...(origin === null ? {} : { Origin: origin }) },
		body: new URLSearchParams({
			email: 'invalid',
			...(submitted === null ? {} : { _token: submitted }),
		}),
	});
}

beforeAll(async () => {
	fixture = await createGeneratedSecurityApp(
		'none',
		['--frontend=react', '--tenancy=none', '--cache=array', '--queue=sync', '--mail=log'],
		{ runtimeRole: 'dedicated' },
	);

	const module = join(fixture.app, 'src/modules/proxy-form');

	await mkdir(module, { recursive: true });
	await writeFile(join(module, 'index.ts'), MODULE);

	const key = join(fixture.app, 'fixture-key.pem');

	const cert = join(fixture.app, 'fixture-cert.pem');

	const certificate = Bun.spawnSync(
		[
			'openssl',
			...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
			...['-keyout', key, '-out', cert, '-subj', '/CN=127.0.0.1'],
			...['-addext', 'subjectAltName=IP:127.0.0.1,DNS:forms.localhost'],
		],
		{ stdout: 'pipe', stderr: 'pipe' },
	);

	expect(certificate.exitCode, certificate.stderr.toString()).toBe(0);
	ca = await Bun.file(cert).text();

	// Stands for the proxy an operator runs: it ends TLS and says what the client asked for.
	edge = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		tls: { key: Bun.file(key), cert: Bun.file(cert) },
		async fetch(request) {
			const headers = new Headers(request.headers);

			headers.delete('content-length');
			headers.delete('forwarded');
			headers.set('x-forwarded-proto', 'https');
			headers.set('x-forwarded-host', headers.get('host') ?? '');
			headers.set('x-forwarded-for', '127.0.0.1');

			const url = new URL(request.url);

			return fetch(new URL(url.pathname + url.search, app?.server.url), {
				method: request.method,
				headers,
				...(request.method === 'POST' ? { body: await request.arrayBuffer() } : {}),
				redirect: 'manual',
			});
		},
	});
	publicOrigin = `https://forms.localhost:${edge.port}`;
	host = new URL(publicOrigin).host;

	// Only what a production deployment of this profile documents.
	environment = {
		APP_ENV: 'production',
		APP_DEBUG: 'false',
		APP_URL: publicOrigin,
		CSRF_TARGET_ORIGIN: publicOrigin,
		DATABASE_URL: fixture.runtimeUrl,
		APP_DATABASE_URL: fixture.runtimeUrl,
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
		TOKEN_HASH_PEPPER: crypto.randomUUID() + crypto.randomUUID(),
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		TENANCY_DRIVER: 'none',
		FRONTEND_MODE: 'react',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		STORAGE_DRIVER: 'local',
		MAIL_DRIVER: 'log',
		MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
		REDIS_URL: '',
		OTEL_SDK_DISABLED: 'true',
		APP_KEY_PREFIX: 'proxy-consumer',
	};
	app = await bootGeneratedApp(fixture.app, {
		environment,
		mode: 'http',
		server: { port: 0, hostname: '127.0.0.1' },
	});

	const page = await throughEdge('/login');

	const setCookie = page.headers.getSetCookie();

	token = (await page.text()).match(/name="_token" value="([^"]+)"/)?.[1] ?? '';
	cookie = setCookie.map((value) => value.split(';')[0]).join('; ');
	expect({ status: page.status, cookies: setCookie.length }).toEqual({ status: 200, cookies: 1 });
	expect(setCookie[0]).toMatch(/; Secure/);
	expect(token).not.toBe('');
});

afterAll(async () => {
	try {
		await edge?.stop(true);
		await app?.application.stop({ reason: 'proxy form tests complete' });
	} finally {
		await fixture?.close();
	}
});

describe('forms of a generated application behind a TLS edge', () => {
	test('the application with its module type-checks', () => {
		const checked = Bun.spawnSync([process.execPath, 'run', 'check'], {
			cwd: fixture.app,
			env: { PATH: process.env.PATH ?? '' },
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(checked.exitCode, checked.stdout.toString() + checked.stderr.toString()).toBe(0);
	});

	test('a form posted from the public origin reaches its handler', async () => {
		const submitted = await submit(publicOrigin, token);

		expect(submitted.status).toBe(422);
		expect(await submitted.json()).toEqual({
			email: 'invalid',
			id: 'naïve',
			protocol: 'http:',
			origin: publicOrigin,
		});
	});

	test('a form without its token or from another origin is refused', async () => {
		for (const [origin, submitted] of [
			[publicOrigin, null],
			[publicOrigin, 'invalid'],
			['https://evil.example.test', token],
			[null, token],
			['null', token],
			[`${publicOrigin}/path`, token],
		] as const) {
			expect((await submit(origin, submitted)).status, `${origin} ${submitted}`).toBe(403);
		}
	});

	test('a host the application does not serve is refused and gets no cookie', async () => {
		const unknown = await throughEdge('/login', { headers: { Host: 'evil.example.test' } });

		expect(unknown.status).toBe(403);
		expect(unknown.headers.getSetCookie()).toEqual([]);
	});

	test('forwarded headers sent straight to the server do not make a request secure', async () => {
		const direct = await fetch(`${app?.server.url.origin}${FORM_PATH}`, {
			method: 'POST',
			headers: {
				Cookie: cookie,
				Origin: publicOrigin,
				'X-Forwarded-Proto': 'https',
				'X-Forwarded-Host': host,
			},
			body: new URLSearchParams({ _token: token, email: 'invalid' }),
		});

		expect(direct.status).toBe(403);
	});

	test('a malformed Host header is refused before a cookie is set', async () => {
		const statuses: number[] = [];

		for (const malformed of ['forms.localhost,evil.example.test', 'user@forms.localhost']) {
			const refused = await fetch(`${app?.server.url.origin}/login`, {
				headers: { Host: malformed },
			});

			statuses.push(refused.status);
			expect(refused.headers.getSetCookie()).toEqual([]);
		}

		expect(statuses).toEqual([403, 400]);
	});

	test('a browser posts the form with its Secure, HttpOnly cookie', async () => {
		let browser: Browser | undefined;

		try {
			browser = await launchChromium();

			const context = await browser.newContext({ ignoreHTTPSErrors: true });

			const page = await context.newPage();

			expect((await page.goto(`${publicOrigin}/login`))?.status()).toBe(200);
			expect(await context.cookies(publicOrigin)).toMatchObject([{ secure: true, httpOnly: true }]);

			const [response] = await Promise.all([
				page.waitForResponse((answer) => answer.request().method() === 'POST'),
				// A plain form with the page's own token, so that no script of the page sends it.
				page.evaluate(`
					const form = document.createElement('form');
					form.method = 'post';
					form.action = ${JSON.stringify(FORM_PATH)};
					form.append(document.querySelector('input[name="_token"]'));
					document.body.append(form);
					form.submit();
				`),
			]);

			expect(response.status()).toBe(422);
			expect(await response.json()).toMatchObject({ protocol: 'http:', origin: publicOrigin });
		} finally {
			await browser?.close();
		}
	});

	test('a target origin that is not an origin stops the boot', async () => {
		await expect(
			bootGeneratedApp(fixture.app, {
				environment: { ...environment, CSRF_TARGET_ORIGIN: 'https://forms.localhost/path' },
				mode: 'http',
				server: { port: 0, hostname: '127.0.0.1' },
			}),
		).rejects.toThrow('CSRF targetOrigin must be');
	});
});
