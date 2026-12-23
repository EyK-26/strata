import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ViewRenderer } from '@getstrata/core/view';
import { createPageResponder } from '@getstrata/core/view/navigation';

import { candidatePackage, CandidatePackageOwnershipError } from '../../scripts/candidate-packages';
import { launchChromium } from '../../scripts/playwright-chromium';
import { chromiumAvailable, testWithInfrastructure } from '../helpers/infrastructure';

// Build outside the repository so workspace aliases cannot bypass the published exports.
async function bundleNavigation() {
	const directory = await mkdtemp(join(tmpdir(), 'strata-navigation-'));

	let cleanup = true;

	try {
		const archive = await candidatePackage('core', directory);

		const scope = join(directory, 'node_modules/@getstrata');

		await mkdir(scope, { recursive: true });
		await new Bun.Archive(Bun.file(archive)).extract(directory);
		await rename(join(directory, 'package'), join(scope, 'core'));
		const server = await Bun.file(join(scope, 'core/dist/entries/view/navigation.js')).text();

		const entry = join(directory, 'main.ts');

		const tsconfig = join(directory, 'tsconfig.json');

		await Bun.write(
			entry,
			"export { createPageNavigation } from '@getstrata/core/view/navigation';",
		);
		await Bun.write(tsconfig, '{}');
		const bundle = await Bun.build({
			entrypoints: [entry],
			target: 'browser',
			tsconfig,
			metafile: true,
		});

		const script = await bundle.outputs[0]?.text();

		return { server, script, inputs: Object.keys(bundle.metafile?.inputs ?? {}) };
	} catch (error) {
		cleanup = !(error instanceof CandidatePackageOwnershipError);
		throw error;
	} finally {
		if (cleanup) {
			await rm(directory, { force: true, recursive: true });
		}
	}
}

const navigation = await bundleNavigation();

test('the packed navigation subpath has a browser entry and retains the Bun server guard', () => {
	expect(navigation.server).toContain('@getstrata/core requires Bun');
	expect(navigation.script).not.toContain('globalThis.Bun');
	expect(
		navigation.inputs.some((path) =>
			path.endsWith('node_modules/@getstrata/core/dist/browser/navigation.js'),
		),
	).toBe(true);
	expect(navigation.script).toContain('createPageNavigation');
});

testWithInfrastructure(await chromiumAvailable(), 'No Chromium for the installed Playwright')(
	'a browser bundle visits same-origin pages, refetches on back and reloads after an asset change',
	async () => {
		const { script } = navigation;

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
