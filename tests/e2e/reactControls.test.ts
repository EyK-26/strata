/**
 * What a form posts from Chromium, control by control, against what a plain HTML form posts: with
 * JavaScript on, and with the script arriving after the visitor has filled everything in. The run
 * without JavaScript is the reference, so no expected value is written by hand.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

import type { Browser, Page } from 'playwright';

import { launchChromium } from '../../scripts/playwright-chromium';
import { createPageRenderer } from '../../src/bootstrap/react/renderer';

const ROOT = resolve(import.meta.dir, '../fixtures/reactControls');

type Posted = Record<string, string[]>;

const posts: Posted[] = [];

/** The path and query each post was sent to. */
const addresses: string[] = [];

/** Held while the browser is to see the HTML alone. */
let script = Promise.resolve();

let server: ReturnType<typeof Bun.serve>;

let browser: Browser;

async function received(request: Request): Promise<Posted> {
	const fields: Posted = {};

	for (const [name, value] of await request.formData()) {
		const sent = typeof value === 'string' ? value : `${value.name}: ${await value.text()}`;

		fields[name] = [...(fields[name] ?? []), sent];
	}

	return fields;
}

const control = (page: Page, name: string) => page.locator(`[name="${name}"]`);

const choice = (page: Page, option: string) => page.locator(`[data-option="${option}"]`);

async function retype(page: Page, name: string, text: string) {
	await control(page, name).fill('');
	await control(page, name).pressSequentially(text);
}

/** How a visitor changes each control; hidden inputs and buttons take no entry. */
const entries: ((page: Page) => Promise<unknown>)[] = [
	(page) => retype(page, 'title', 'second'),
	(page) => page.locator('input[name="step"]').fill('two'),
	(page) => retype(page, 'method', 'put'),
	(page) => retype(page, 'elements', 'some'),
	(page) => retype(page, 'price', '1.05'),
	(page) => retype(page, 'quantity', '-0.50'),
	(page) => control(page, 'due').fill('2026-02-03'),
	(page) => retype(page, 'body', 'two\nlines'),
	(page) => control(page, 'visible').uncheck(),
	(page) => choice(page, 'tags-y').check(),
	(page) => choice(page, 'plan-pro').check(),
	(page) => choice(page, 'size-1').check(),
	(page) => control(page, 'kind').selectOption('b'),
	(page) => control(page, 'colors').selectOption(['blue', 'green']),
	(page) =>
		control(page, 'cover').setInputFiles({
			name: 'c.txt',
			mimeType: 'text/plain',
			buffer: Buffer.from('cover'),
		}),
];

const NAMES = [
	'_token',
	'title',
	'price',
	'quantity',
	'due',
	'body',
	'visible',
	'tags',
	'plan',
	'size',
	'kind',
	'unmatched',
	'colors',
	'source',
	'chips[]',
	'cover',
	'action',
	'method',
	'elements',
	'step',
];

type Mode = 'off' | 'on' | 'late';

interface Run {
	readonly posted: Posted;
	/** `values` as the page holds them when the form is submitted. */
	readonly values: string | null;
}

async function post(mode: Mode, fill: boolean): Promise<Run> {
	const context = await browser.newContext({
		javaScriptEnabled: mode !== 'off',
		baseURL: server.url.href,
	});

	context.setDefaultTimeout(10_000);

	const page = await context.newPage();

	const arrival = Promise.withResolvers<void>();

	script = mode === 'late' ? arrival.promise : Promise.resolve();

	// A module script holds back `DOMContentLoaded`, so wait for the HTML alone.
	await page.goto('/', { waitUntil: 'commit' });
	await page.getByRole('button', { name: 'Draft' }).waitFor();

	if (mode === 'on') {
		await page.waitForFunction('window.ready === true');
	}

	for (const enter of fill ? entries : []) {
		await enter(page);
	}

	arrival.resolve();

	if (mode !== 'off') {
		await page.waitForFunction('window.ready === true');
	}

	const values = await page.locator('output').textContent();

	await page.getByRole('button', { name: 'Draft' }).click();
	await page.waitForURL('**/done');
	await context.close();

	return { posted: posts.pop() ?? {}, values };
}

beforeAll(async () => {
	const pages = await createPageRenderer({
		root: ROOT,
		production: false,
		route: () => ['POST', '/'],
	});

	server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);

			if (pathname.startsWith('/_strata/')) {
				await script;

				return pages.asset(request);
			}

			if (request.method === 'POST') {
				const fields = await received(request);

				addresses.push(request.url.slice(new URL(request.url).origin.length));

				if (fields.elements?.[0] === 'refused') {
					return Response.json({ details: { elements: ['Not these.'] } }, { status: 422 });
				}

				posts.push(fields);

				return request.headers.has('strata-form')
					? new Response(null, { status: 204, headers: { 'strata-location': '/done' } })
					: new Response(null, { status: 303, headers: { location: '/done' } });
			}

			const html =
				pathname === '/done'
					? '<h1>done</h1>'
					: await pages.render('controls', {}, { csrfToken: 'token' });

			return new Response(html, { headers: { 'content-type': 'text/html' } });
		},
	});
	browser = await launchChromium();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await server?.stop(true);
});

test('a refusal is shown, and its control takes the focus', async () => {
	const context = await browser.newContext({ baseURL: server.url.href });

	context.setDefaultTimeout(10_000);

	const page = await context.newPage();

	script = Promise.resolve();
	await page.goto('/');
	await page.waitForFunction('window.ready === true');
	await retype(page, 'elements', 'refused');
	await page.getByRole('button', { name: 'Draft' }).click();
	await page.waitForFunction("document.activeElement?.getAttribute('name') === 'elements'");

	expect(await control(page, 'elements').getAttribute('aria-invalid')).toBe('true');
	await context.close();
}, 60_000);

for (const fill of [true, false]) {
	describe(fill ? 'every control changed' : 'no control touched', () => {
		const sent = {} as Record<Mode, Posted>;

		const held = {} as Record<Mode, string | null>;

		beforeAll(async () => {
			for (const mode of ['off', 'on', 'late'] as const) {
				const run = await post(mode, fill);

				sent[mode] = run.posted;
				held[mode] = run.values;
			}
		}, 90_000);

		test.each(['on', 'late'] as const)('JavaScript %s posts the same fields', (mode) => {
			expect(Object.keys(sent[mode]).sort()).toEqual(Object.keys(sent.off).sort());
		});

		test.each(NAMES)('%s arrives as a plain form sends it', (name) => {
			expect({ on: sent.on[name], late: sent.late[name] }).toEqual({
				on: sent.off[name],
				late: sent.off[name],
			});
		});

		test('every mode posts to the address of the route', () => {
			expect(new Set(addresses)).toEqual(new Set(['/']));
		});

		if (fill) {
			test('a script that arrives late holds what the visitor entered', () => {
				expect(JSON.parse(held.late ?? '')).toMatchObject({ elements: 'some', step: 'two' });
			});
		}

		// A control nobody touched leaves the state alone, whatever it is able to show of it.
		if (!fill) {
			test.each(['on', 'late'] as const)('JavaScript %s holds the initial values', (mode) => {
				expect(held[mode]).toBe(held.off);
			});
		}

		test('the reference holds what the controls show', () => {
			expect(Object.keys(sent.off).sort()).toEqual(
				NAMES.filter((name) => !fill || name !== 'visible').sort(),
			);
		});
	});
}
