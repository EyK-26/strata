import { expect } from 'bun:test';

import { ViewRenderer } from '@getstrata/core/view';
import { createPageResponder } from '@getstrata/core/view/navigation';

import { launchChromium } from '../../scripts/playwright-chromium';
import { chromiumAvailable, testWithInfrastructure } from '../helpers/infrastructure';

testWithInfrastructure(await chromiumAvailable(), 'No Chromium for the installed Playwright')(
	'a browser bundle visits same-origin pages, refetches on back and reloads after an asset change',
	async () => {
		const bundle = await Bun.build({
			entrypoints: [import.meta.resolveSync('../../src/core/view/navigation.ts')],
			target: 'browser',
		});

		const script = await bundle.outputs[0]?.text();

		expect(script).toContain('createPageNavigation');
		const paths: string[] = [];

		let version = 'one';

		const views = new ViewRenderer({
			async render() {
				return `<!DOCTYPE html><body><main>SSR</main><a href="/second">Visit</a><script type="module">
 import {createPageNavigation} from '/navigation.js';
 const nav=createPageNavigation(window,'one',{example: props=>{document.querySelector('main').textContent=props.path;}});
 document.querySelector('a').onclick=event=>{
 event.preventDefault();
 nav.visit(event.currentTarget.href);
 };
 document.body.dataset.ready='yes';</script></body>`;
			},
		});

		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;

				if (path === '/navigation.js') {
					return new Response(script, { headers: { 'Content-Type': 'text/javascript' } });
				}

				if (path === '/favicon.ico') {
					return new Response(null, { status: 204 });
				}

				paths.push(`${request.headers.get('X-Strata-Page') ? 'page' : 'html'}:${path}`);

				return createPageResponder(views, version)(request, 'example', { path });
			},
		});

		let browser: import('playwright').Browser | undefined;

		try {
			browser = await launchChromium();
			const tab = await browser.newPage();

			await tab.goto(server.url.href);
			await tab.locator('body[data-ready=yes]').waitFor();
			expect(await tab.locator('main').textContent()).toBe('SSR');
			await tab.getByRole('link').click();
			await tab.getByText('/second', { exact: true }).waitFor();
			expect(new URL(tab.url()).pathname).toBe('/second');
			await tab.goBack();
			await tab.getByText('/', { exact: true }).waitFor();
			version = 'two';
			await tab.getByRole('link').click();
			await tab.getByText('SSR', { exact: true }).waitFor();
			expect(paths).toEqual(['html:/', 'page:/second', 'page:/', 'page:/second', 'html:/second']);
		} finally {
			await browser?.close();
			await server.stop(true);
		}
	},
);
