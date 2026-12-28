/**
 * What a form posts from Chromium, control by control, against what a plain HTML form posts: with
 * JavaScript on, and with the script arriving after the visitor has filled everything in. The run
 * without JavaScript is the reference, so no expected value is written by hand.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

import { bootApplication, defineApplication } from '@getstrata/framework/application';
import { ValidationError } from '@getstrata/framework/errors';
import { defineRoutes, get, group, post, redirect, view } from '@getstrata/framework/routes';
import type { Browser, BrowserContext, Page } from 'playwright';

import { launchChromium } from '../../scripts/playwright-chromium';
import Controls from '../fixtures/reactControls/resources/js/pages/controls';
import { unusedPort } from '../helpers/freePort';

type Posted = Record<string, string[]>;

const posts: Posted[] = [];

/** The path and query each post was sent to. */
const addresses = new Set<string>();

let origin: string;

let stop: () => Promise<unknown>;

let browser: Browser;

/** One visitor for every run, so that each posts the same token. */
let visitor: Awaited<ReturnType<BrowserContext['storageState']>> | undefined;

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

async function submit(mode: Mode, fill: boolean): Promise<Run> {
	const context = await browser.newContext({
		javaScriptEnabled: mode !== 'off',
		baseURL: origin,
		storageState: visitor,
	});

	context.setDefaultTimeout(10_000);

	const page = await context.newPage();

	const arrival = Promise.withResolvers<void>();

	if (mode === 'late') {
		await page.route('**/_strata/pages/**', async (route) => {
			await arrival.promise;
			await route.continue();
		});
	}

	// A module script holds back `DOMContentLoaded`, so wait for the HTML alone.
	await page.goto('/', { waitUntil: 'commit' });
	await page.getByRole('button', { name: 'Draft' }).waitFor();

	if (mode === 'on') {
		await page.locator('output[data-hydrated=true]').waitFor();
	}

	for (const enter of fill ? entries : []) {
		await enter(page);
	}

	arrival.resolve();

	if (mode !== 'off') {
		await page.locator('output[data-hydrated=true]').waitFor();
	}

	const values = await page.locator('output').textContent();

	await page.getByRole('button', { name: 'Draft' }).click();
	await page.waitForURL('**/done');
	visitor ??= await context.storageState();
	await context.close();

	return { posted: posts.pop() ?? {}, values };
}

beforeAll(async () => {
	const definition = defineApplication({
		name: 'controls',
		frontend: 'react',
		routes: {
			web: defineRoutes({
				controls: group(
					{},
					{
						show: get('/', () => view(Controls, {})),
						store: post('/', async ({ request }) => {
							const fields = await received(request);

							const { pathname, search } = new URL(request.url);

							addresses.add(pathname + search);

							if (fields.elements?.[0] === 'refused') {
								throw new ValidationError('Not these.', { elements: ['Not these.'] });
							}

							posts.push(fields);

							return redirect('/done');
						}),
						done: get('/done', () => new Response('done')),
					},
				),
			}),
		},
		register: {
			models: [],
			policies: [],
			jobs: [],
			providers: [],
			modules: [],
			listeners: [],
			observers: [],
			schedule() {},
			languages: [],
		},
	});

	const port = unusedPort();

	origin = `http://127.0.0.1:${port}`;

	const { application } = await bootApplication(definition, {
		root: resolve(import.meta.dir, '../fixtures/reactControls'),
		mode: 'http',
		environment: {
			APP_ENV: 'test',
			APP_URL: origin,
			PORT: String(port),
			DATABASE_URL: process.env.APP_DATABASE_URL,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			SESSION_SECRET: 'react-controls-session-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'react-controls-signing-secret-of-sufficient-length',
		},
	});

	stop = () => application.stop();
	browser = await launchChromium();
});

afterAll(async () => {
	await browser?.close();
	await stop?.();
});

test('a refusal is shown, and its control takes the focus', async () => {
	const context = await browser.newContext({ baseURL: origin });

	context.setDefaultTimeout(10_000);

	const page = await context.newPage();

	await page.goto('/');
	await page.locator('output[data-hydrated=true]').waitFor();
	await retype(page, 'elements', 'refused');
	await page.getByRole('button', { name: 'Draft' }).click();
	await page.locator('[name=elements]:focus').waitFor();

	expect(await control(page, 'elements').getAttribute('aria-invalid')).toBe('true');
	await context.close();
});

for (const fill of [true, false]) {
	describe(fill ? 'every control changed' : 'no control touched', () => {
		const sent = {} as Record<Mode, Posted>;

		const held = {} as Record<Mode, string | null>;

		beforeAll(async () => {
			for (const mode of ['off', 'on', 'late'] as const) {
				const run = await submit(mode, fill);

				sent[mode] = run.posted;
				held[mode] = run.values;
			}
		});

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
			expect([...addresses]).toEqual(['/']);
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
