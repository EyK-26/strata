/** The panel the passkey script adds to the account pages, in Chromium, before stubbed answers. */
import { afterAll, beforeAll, expect, test } from 'bun:test';

import type { Browser } from 'playwright';

import { launchChromium } from '../../scripts/playwright-chromium';
import { passkeyBrowserScript } from '../../src/bootstrap/auth/passkeyBrowserScript';

let server: ReturnType<typeof Bun.serve>;

let browser: Browser;

const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } });

beforeAll(async () => {
	server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(request) {
			const { pathname } = new URL(request.url);

			switch (`${request.method} ${pathname}`) {
				case 'GET /account':
					return html('<div data-passkeys="manage"></div><script src="/passkeys.js"></script>');
				case 'GET /passkeys.js':
					return new Response(passkeyBrowserScript(), {
						headers: { 'content-type': 'text/javascript' },
					});
				case 'GET /api/v1/auth/csrf':
					return Response.json({ token: 'token' });
				case 'GET /api/v1/auth/passkeys':
					return Response.json({ devices: [{ id: 'one', name: 'Laptop' }] });
				case 'POST /api/v1/auth/passkeys':
					return Response.json({ error: 'Password confirmation required.' }, { status: 423 });
				default:
					return html('<h1>confirm</h1>');
			}
		},
	});
	browser = await launchChromium();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await server?.stop(true);
});

test.each(['Add passkey', 'Remove passkey'])(
	'"%s" that needs a confirmed password goes to the confirmation page and names this one',
	async (button) => {
		const context = await browser.newContext({ baseURL: server.url.href });

		context.setDefaultTimeout(10_000);

		const page = await context.newPage();

		// `localhost` is a secure context, which the panel needs.
		await page.goto(`http://localhost:${server.port}/account?tab=security`);
		await page.getByText('Saved passkeys: 1').waitFor();
		await page.getByRole('button', { name: button }).click();
		await page.waitForURL('**/confirm-password?**');

		expect(new URL(page.url()).searchParams.get('redirect')).toBe('/account?tab=security');
		await context.close();
	},
	60_000,
);
