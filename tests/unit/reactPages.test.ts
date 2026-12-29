/** The server render and the browser build of the pages under `resources/js/pages`. */
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { LOGGER_TOKEN } from '#core/contracts/serviceTokens';
import { valueService } from '#core/contracts/services';
import { setLanguages, withLanguage } from '#core/language/language';
import { appLogger } from '#core/logging/logger';

import { buildPages, readPageBuild, writePageBuild } from '../../src/bootstrap/react/build';
import { createPageRenderer, type PageRenderer } from '../../src/bootstrap/react/renderer';
import { createViewServices } from '../../src/bootstrap/viewProvider';
import { startServices } from '../helpers/startServices';

const FIXTURE = join(import.meta.dir, '../fixtures/reactPages');

const routes: Record<string, [string, string]> = {
	'projects.create': ['GET', '/projects/create'],
	'projects.store': ['POST', '/projects'],
	'projects.edit': ['GET', '/projects/:project/edit'],
	'projects.update': ['PUT', '/projects/:project'],
	'projects.destroy': ['DELETE', '/projects/:project'],
};

const made: string[] = [];

afterAll(async () => {
	for (const directory of made) {
		await rm(directory, { recursive: true, force: true });
	}
});

/**
 * An application inside the repository, so that its pages resolve React and the framework. It is
 * under `.tmp`, which git and the type check pass over if a killed run leaves it.
 */
async function application(files: Record<string, string>): Promise<string> {
	const temporary = join(import.meta.dir, '../.tmp');

	await mkdir(temporary, { recursive: true });

	const root = await mkdtemp(join(temporary, 'reactPages-'));

	made.push(root);

	for (const [name, contents] of Object.entries(files)) {
		await mkdir(dirname(join(root, 'resources/js', name)), { recursive: true });
		await writeFile(join(root, 'resources/js', name), contents);
	}

	return root;
}

const renderer = (root: string, production = false): Promise<PageRenderer> =>
	createPageRenderer({ root, production, serving: production, route: (name) => routes[name] });

const page = (body: string, head = 'export const hydrate = true;') =>
	`${head}\nexport default function Page(props: any) { return ${body}; }\n`;

const stateOf = (html: string) =>
	JSON.parse(
		/<script id="strata-state" type="application\/json">(.*?)<\/script>/.exec(html)?.[1] ?? '',
	);

const context = { csrfToken: 'csrf-1' };

describe('a rendered page', () => {
	test('sends a hydrating page its data, errors, token and routes, and nothing else', async () => {
		const pages = await renderer(FIXTURE);

		const html = await pages.render(
			'projects/edit',
			{ project: { id: 7, name: '</script><b>' } },
			{ ...context, layoutData: { title: 'Secret layout title', user: 'ada' }, layout: {} },
		);

		expect(html).toStartWith('<!DOCTYPE html><html lang="en">');
		expect(html).toContain('<title>Secret layout title</title>');
		expect(html).not.toContain('</script><b>');
		expect(stateOf(html)).toEqual({
			csrfToken: 'csrf-1',
			language: { tag: 'en', messages: {} },
			errors: {},
			old: {},
			props: { project: { id: 7, name: '</script><b>' } },
			routes: { 'projects.update': ['PUT', '/projects/:project'] },
		});
		expect(html).toContain('action="/projects/7?_method=PUT"');
		expect(html).toContain('encType="multipart/form-data"');
		expect(html).toContain('<input type="hidden" name="_token" value="csrf-1"/>');
	});

	test('posts an account form to its path with the query of the page', async () => {
		const root = await application({
			'pages/reset.tsx': `import { Form, useForm } from '@getstrata/framework/react';
export default function Reset() {
	const form = useForm('auth.resetPassword', { password: '' } as never) as any;
	return <Form form={form}><p>{form.errors.form}</p></Form>;
}
`,
		});

		const html = await (
			await renderer(root)
		).render(
			'reset',
			{},
			{
				...context,
				route: () => ['POST', '/reset-password?token=a&signature=b'],
				form: {
					posted: { verb: 'POST', action: '/reset-password?token=a&signature=b' },
					errors: { form: ['That link expired.'] },
					old: {},
				},
			},
		);

		expect(html).toContain('action="/reset-password?token=a&amp;signature=b"');
		expect(html).toContain('That link expired.');
	});

	test('gives a refused post to the one form it was sent from', async () => {
		const pages = await renderer(FIXTURE);

		const html = await pages.render(
			'projects/index',
			{
				projects: [
					{ id: 1, name: 'one' },
					{ id: 2, name: 'two' },
				],
			},
			{
				...context,
				form: {
					posted: { verb: 'DELETE', action: '/projects/2' },
					errors: { form: ['It stays.'] },
					old: {},
				},
			},
		);

		expect(html.match(/It stays\.<\/p>/g)).toHaveLength(1);
		expect(html.indexOf('It stays.</p>')).toBeGreaterThan(
			html.indexOf('/projects/2?_method=DELETE'),
		);
	});

	test('renders a page without hydrate as HTML alone, with the old input in its fields', async () => {
		const pages = await renderer(FIXTURE);

		const html = await pages.render(
			'projects/settings',
			{ project: { id: 1, name: 'stored' } },
			{
				...context,
				form: {
					posted: { verb: 'PUT', action: '/projects/1' },
					errors: { name: ['Taken.'] },
					old: { name: 'typed' },
				},
			},
		);

		expect(html).toContain('value="typed"');
		expect(html).toContain('aria-invalid="true"');
		expect(html).not.toContain('<script');
	});

	test.each([
		['a field that was not kept', {}],
		['a field the form posted nothing for', { name: [] }],
	])('keeps the initial value of %s', async (_case, old) => {
		const pages = await renderer(FIXTURE);

		const html = await pages.render(
			'projects/settings',
			{ project: { id: 1, name: 'stored' } },
			{ ...context, form: { posted: { verb: 'PUT', action: '/projects/1' }, errors: {}, old } },
		);

		expect(html).toContain('value="stored"');
	});

	test('refuses data that the browser would not read back as it is', async () => {
		const root = await application({ 'pages/show.tsx': page('<p>{String(props.at)}</p>') });

		const pages = await renderer(root);

		await expect(pages.render('show', { at: new Date() }, context)).rejects.toThrow(
			'Page "show" hydrates: data.at is a Date; send a string.',
		);
		await expect(pages.render('show', { rows: [{ n: 1n }] }, context)).rejects.toThrow(
			'data.rows.0.n is not plain JSON data',
		);
		await expect(pages.render('show', { model: new (class Row {})() }, context)).rejects.toThrow(
			'data.model is not plain JSON data',
		);
	});

	test('gives the layout data to the layout alone, on the server too', async () => {
		const root = await application({
			'pages/show.tsx': page('<p>{Object.keys(props).join()}</p>'),
			'layout.tsx':
				'export default function Layout({ user, children }: any) { return <html><body>{user}{children}</body></html>; }\n',
		});

		const html = await (
			await renderer(root)
		).render(
			'show',
			{},
			{
				...context,
				layoutData: { user: 'ada' },
			},
		);

		expect(html).toContain('<p></p>');
		expect(JSON.stringify(stateOf(html))).not.toContain('ada');
		expect(html).toContain('<body>ada');
	});

	test('fills boxes and lists from the old input of a refused post', async () => {
		const root = await application({
			'pages/boxes.tsx': `import { useForm } from '@getstrata/framework/react';
export default function Boxes() {
	const form = useForm('projects.store', { agree: false, news: true, secret: true, tags: [], color: [] } as never) as any;
	return <p><input type="checkbox" {...form.field('agree')} /><input type="checkbox" {...form.field('news')} />
		<input type="checkbox" {...form.field('secret')} />
		<input type="checkbox" {...form.field('tags', 'a')} /><input type="checkbox" {...form.field('tags', 'b')} />
		<select {...form.field('color')}><option value="red">red</option></select></p>;
}
`,
		});

		const html = await (
			await renderer(root)
		).render(
			'boxes',
			{},
			{
				...context,
				form: {
					posted: { verb: 'POST', action: '/projects' },
					errors: {},
					old: { agree: 'on', news: [], tags: 'b', color: ['red'] },
				},
			},
		);

		expect(html).toMatch(/name="agree" checked=""/);
		// Posted nothing: unticked. Not kept at all: as it started.
		expect(html).not.toMatch(/name="news" checked/);
		expect(html).toMatch(/name="secret" checked=""/);
		expect(html.match(/name="tags"[^>]*checked=""/g)).toHaveLength(1);
		expect(html).toContain('<option value="red" selected="">');
	});

	test('takes a page by its component and names one that no file exports', async () => {
		const root = await application({ 'pages/show.tsx': page('<p>shown</p>') });

		const pages = await renderer(root);

		const { default: Show } = await import(join(root, 'resources/js/pages/show.tsx'));

		expect(await pages.render(Show, {}, { ...context, layout: false })).toContain('<p>shown</p>');

		function Elsewhere() {
			return null;
		}

		await expect(pages.render(Elsewhere, {}, context)).rejects.toThrow(
			'view(Elsewhere): no file under resources/js/pages default-exports it.',
		);
		await expect(pages.render('missing', {}, context)).rejects.toThrow(
			'No page file resources/js/pages/missing.tsx.',
		);
	});

	test('fails at the first render when a route name is not written in the page', async () => {
		const root = await application({
			'pages/go.tsx': `import { route } from '@getstrata/framework/react';\n${page(
				"<a href={route(['projects', 'create'].join('.'))}>go</a>",
			)}`,
		});

		await expect((await renderer(root)).render('go', {}, context)).rejects.toThrow(
			'Unknown route "projects.create"',
		);
	});

	test('sends the routes named in the files a page imports, not those in comments', async () => {
		const root = await application({
			'pages/go.tsx': `import { Link } from '../link';\nimport data from '../data.json';\nimport '../again';\n// 'projects.destroy'\n${page('<Link {...data} />')}`,
			'data.json': '{}',
			'again.ts': "import './link';\n",
			'link.tsx':
				"import { route } from '@getstrata/framework/react';\nexport function Link() { return <a href={route('projects.create')}>new</a>; }\n",
		});

		const html = await (await renderer(root)).render('go', {}, context);

		expect(stateOf(html).routes).toEqual({ 'projects.create': ['GET', '/projects/create'] });
	});

	test('sends the routes named in files a page imports through a path alias', async () => {
		const root = await application({
			'pages/go.tsx': `import { Link } from '@/link';\n${page('<Link />')}`,
			'link.tsx':
				"import { route } from '@getstrata/framework/react';\nexport function Link() { return <a href={route('projects.create')}>new</a>; }\n",
		});

		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				extends: join(FIXTURE, 'tsconfig.json'),
				compilerOptions: {
					paths: {
						'@/*': ['./resources/js/*'],
						'@getstrata/framework/*': ['../../../packages/strata-framework/src/*'],
					},
				},
			}),
		);

		const html = await (await renderer(root)).render('go', {}, context);

		expect(stateOf(html).routes).toEqual({ 'projects.create': ['GET', '/projects/create'] });
	});

	test('keeps the ids of the layout apart from those of the page', async () => {
		const root = await application({
			'pages/show.tsx': `import { useId } from 'react';\nexport default function Page() { return <p id={useId()}>page</p>; }\n`,
			'layout.tsx':
				"import { useId } from 'react';\nexport default function Layout({ children }: any) { return <html><body><p id={useId()}>layout</p>{children}</body></html>; }\n",
		});

		const html = await (await renderer(root)).render('show', {}, context);

		const ids = [...html.matchAll(/<p id="([^"]+)"/g)].map(([, id]) => id);

		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
	});

	test('puts nothing of the environment of the build into a script', async () => {
		// A variable the process started with: the bundler reads its own environment.
		const root = await application({ 'pages/show.tsx': page('<p>{process.env.PATH}</p>') });

		const { files } = await buildPages(root);

		const scripts = await Promise.all([...files.values()].map((file) => file.text()));

		expect(scripts.join('')).not.toContain(process.env.PATH);
	});

	test('takes a build made with another version of React as out of date', async () => {
		// No JSX: the stand-in package has no runtime for it.
		const root = await application({
			'pages/still.tsx': 'export default function Still() { return null; }\n',
		});

		// Without the repository's path aliases, the installed packages resolve.
		await writeFile(join(root, 'tsconfig.json'), '{}');

		const install = async (version: string) => {
			const directory = join(root, 'node_modules/react');

			await mkdir(directory, { recursive: true });
			await writeFile(
				join(directory, 'package.json'),
				JSON.stringify({ version, exports: { '.': './index.js' } }),
			);
			await writeFile(join(directory, 'index.js'), '');
		};

		await install('1.0.0');

		const { hash } = await writePageBuild(root);

		await install('1.0.1');
		expect((await buildPages(root)).hash).not.toBe(hash);
	});

	test('takes a build made with another version of the framework as out of date', async () => {
		const root = await application({ 'pages/still.tsx': page('<p>x</p>', '') });

		// The build names the package it stands in, so a copy of it stands for another release.
		const framework = await application({});

		await copyFile(
			resolve(import.meta.dir, '../../src/bootstrap/react/build.ts'),
			join(framework, 'build.ts'),
		);

		const release = (version: string) =>
			writeFile(join(framework, 'package.json'), JSON.stringify({ version }));

		const { buildPages: built }: typeof import('../../src/bootstrap/react/build') = await import(
			join(framework, 'build.ts')
		);

		await release('1.0.0');

		const { hash } = await built(root);

		await release('1.0.1');

		expect((await built(root)).hash).not.toBe(hash);
	});

	test('the pages of an application warn through its logger', async () => {
		const root = await application({
			'pages/live.tsx': page('<button onClick={() => 1}>x</button>', ''),
		});

		const warnings: string[] = [];

		const ignore = () => {};

		const started = await startServices([
			valueService(LOGGER_TOKEN, {
				debug: ignore,
				info: ignore,
				error: ignore,
				warn: (message: string) => void warnings.push(message),
			}),
			...createViewServices({ env: { APP_ENV: 'test' }, root, serving: false, routes: {} }),
		]);

		await started.application.stop();
		expect(warnings).toEqual([expect.stringContaining('does not run in the browser')]);
	});

	test('warns once about a page that needs hydrate to do what it says', async () => {
		const root = await application({
			'pages/live.tsx': page('<button onClick={() => 1}>x</button>', ''),
			'pages/still.tsx': page('<p>x</p>', ''),
		});

		const warn = spyOn(appLogger, 'warn').mockImplementation(() => {});

		try {
			const pages = await renderer(root);

			await pages.render('live', {}, context);
			await pages.render('live', {}, context);
			expect(warn.mock.calls).toEqual([
				[
					'resources/js/pages/live.tsx handles events or state but does not run in the browser. Add "export const hydrate = true;".',
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	test('starts for an application without a pages directory', async () => {
		const pages = await renderer(await application({ 'other.ts': '' }));

		await expect(pages.render('home', {}, context)).rejects.toThrow('No page file');
	});

	test('refuses a page file without a default export', async () => {
		const root = await application({ 'pages/empty.tsx': 'export const hydrate = true;\n' });

		await expect(renderer(root)).rejects.toThrow(
			'resources/js/pages/empty.tsx has no default export: export its page.',
		);
	});
});

describe('the language of a page', () => {
	const german = {
		tag: 'de',
		messages: { 'Hello, :name': 'Hallo, :name', Close: '</script><b>' },
	};

	const greeting = `import { useLanguage } from '@getstrata/framework/react';
export const hydrate = true;
export default function Greeting() {
	const { language, t } = useLanguage();

	return <p lang={language}>{t('Hello, :name', { name: 'Ada' })} {t('Close')} {t('Unknown')}</p>;
}
`;

	const layout = `import { useLanguage } from '@getstrata/framework/react';
export default function Layout({ children }: any) {
	const { language, t } = useLanguage();

	return <html lang={language}><body><h1>{t('Hello, :name', { name: 'layout' })}</h1>{children}</body></html>;
}
`;

	afterEach(() => setLanguages());

	test('is rendered into the page and the layout, and sent with a page that hydrates', async () => {
		setLanguages({ files: [german], vary: [] });

		const root = await application({ 'pages/greeting.tsx': greeting, 'layout.tsx': layout });

		const pages = await renderer(root);

		const html = await withLanguage('de', () => pages.render('greeting', {}, context));

		expect(html).toContain('<html lang="de">');
		expect(html).toContain('<h1>Hallo, layout</h1>');
		expect(html).toContain('<p lang="de">Hallo, Ada');
		expect(html).toContain('&lt;/script&gt;&lt;b&gt;');
		// The messages reach the browser inside the state, which they cannot end.
		expect(html).not.toContain('</script><b>');
		expect(stateOf(html)).toMatchObject({ language: german });

		const bare = await withLanguage('de', () =>
			pages.render('greeting', {}, { ...context, layout: false }),
		);

		expect(bare).toStartWith('<!DOCTYPE html><html lang="de">');
	});

	test('sends an empty set of messages in plain English, and those of an en file', async () => {
		setLanguages({ files: [german], vary: [] });

		const pages = await renderer(await application({ 'pages/greeting.tsx': greeting }));

		const english = stateOf(await pages.render('greeting', {}, context));

		expect(english.language).toEqual({ tag: 'en', messages: {} });

		const reworded = { tag: 'en', messages: { 'Hello, :name': 'Hi, :name' } };

		setLanguages({ files: [reworded], vary: [] });

		const html = await pages.render('greeting', {}, context);

		expect(html).toContain('Hi, Ada');
		expect(stateOf(html)).toMatchObject({ language: reworded });
	});

	test('sends nothing of it with a page that does not hydrate', async () => {
		setLanguages({ files: [german], fixed: german, vary: [] });

		const root = await application({
			'pages/still.tsx': greeting.replace('export const hydrate = true;', ''),
		});

		const html = await (await renderer(root)).render('still', {}, context);

		expect(html).toContain('<p lang="de">Hallo, Ada');
		expect(html).not.toContain('<script');
	});
});

describe('the browser build', () => {
	test.each([
		["import { readFileSync } from 'node:fs';", 'readFileSync', 'runs in the browser'],
		["import { SQL } from 'bun';", 'SQL', 'runs in the browser'],
		["import './page.css';", '1', 'put them in public/'],
		[
			"import { writeAuditEvent } from '@getstrata/framework/logging';",
			'writeAuditEvent',
			'imports only @getstrata/framework/react',
		],
		[
			"import { secret } from '../../../server';",
			'secret',
			'It is outside resources/js: move it there, or use "import type" for a type.',
		],
	])('refuses %s', async (statement, used, reason) => {
		const root = await application({
			'pages/bad.tsx': `${statement}\n${page(`<p>{String(${used})}</p>`)}`,
			'pages/page.css': '',
		});

		await writeFile(join(root, 'server.ts'), "export const secret = 'x';\n");

		await expect(buildPages(root)).rejects.toThrow(reason);

		const pages = await renderer(root);

		// A failed build is tried again, so that a corrected page is served.
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(pages.render('bad', {}, context)).rejects.toThrow();
		}
	});

	test('builds a page that imports the client from the framework package', async () => {
		const root = await application({
			'pages/form.tsx': `import { Form, useForm } from '@getstrata/framework/react';\n${page(
				'<Form form={useForm({})} action="projects.store" />',
			)}`,
		});

		expect((await buildPages(root)).pages.form?.routes).toContain('projects.store');
	});

	test('builds nothing for an application without a hydrating page', async () => {
		const root = await application({ 'pages/still.tsx': page('<p>x</p>', '') });

		expect((await buildPages(root)).files.size).toBe(0);
		await renderer(root, true);
	});

	test('serves a compressed script to a browser that takes gzip', async () => {
		const root = await application({ 'pages/show.tsx': page('<p>one</p>') });

		const written = await writePageBuild(root);

		const pages = await renderer(root, true);

		const script = written.pages.show?.script ?? '';

		const ask = (accept?: string) =>
			pages.asset(
				new Request(`http://app.test/_strata/pages/${script}`, {
					headers: accept === undefined ? {} : { 'accept-encoding': accept },
				}),
			);

		const plain = await (await written.files.get(script))?.text();

		for (const accept of ['gzip, deflate, br', 'br;q=1, GZIP;q=0.5']) {
			const response = ask(accept);

			expect(response.headers.get('content-encoding')).toBe('gzip');
			expect(response.headers.get('vary')).toBe('Accept-Encoding');
			const body = new Uint8Array(await response.arrayBuffer());

			expect(body.byteLength).toBeLessThan((plain ?? '').length);
			expect(new TextDecoder().decode(Bun.gunzipSync(body))).toBe(plain ?? '');
		}

		for (const accept of [undefined, 'br', 'gzip;q=0', 'gzip;q=0.000, br']) {
			const response = ask(accept);

			expect(response.headers.get('content-encoding')).toBeNull();
			expect(response.headers.get('vary')).toBe('Accept-Encoding');
			expect(await response.text()).toBe(plain ?? '');
		}
	});

	test('gives every page a script of its own, however alike their names', async () => {
		const names = ['a/b', 'a--b', 'a_sb', 'a_u/b', 'a_/sb'];

		const root = await application(
			Object.fromEntries(names.map((name) => [`pages/${name}.tsx`, page(`<p>${name}</p>`)])),
		);

		const written = await writePageBuild(root);

		const scripts = names.map((name) => written.pages[name]?.script ?? '');

		expect(new Set(scripts).size).toBe(names.length);
		for (const [index, script] of scripts.entries()) {
			expect(await written.files.get(script)?.text()).toContain(names[index] as string);
		}
	});

	test('serves what was built and refuses a missing or outdated build in production', async () => {
		const root = await application({ 'pages/show.tsx': page('<p>one</p>') });

		await expect(renderer(root, true)).rejects.toThrow('dist/pages does not exist');

		const written = await writePageBuild(root);

		const pages = await renderer(root, true);

		const script = written.pages.show?.script ?? '';

		const found = pages.asset(new Request(`http://app.test/_strata/pages/${script}`));

		expect(found.status).toBe(200);
		expect(found.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
		expect((await found.text()).length).toBeGreaterThan(1000);

		for (const path of ['/_strata/pages/none.js', '/_strata/pages/manifest.json', '/elsewhere']) {
			const missing = pages.asset(new Request(`http://app.test${path}`));

			expect(missing.status).toBe(404);
			expect(missing.headers.get('cache-control')).toBe('no-store');
			// A browser asking for a script is not answered in JSON.
			expect(await missing.text()).toBe('Not found');
		}

		const asked = pages.asset(
			new Request('http://app.test/_strata/pages/none.js', {
				headers: { accept: 'application/json' },
			}),
		);

		expect([asked.status, await asked.json()]).toMatchObject([404, { code: 'not_found' }]);

		expect((await readPageBuild(root)).hash).toBe(written.hash);
		const manifest = join(root, 'dist/pages/manifest.json');

		await writeFile(manifest, JSON.stringify({ hash: written.hash, pages: {}, files: [] }));
		await expect((await renderer(root, true)).render('show', {}, context)).rejects.toThrow(
			'The page build holds no script for "show".',
		);
		await writeFile(join(root, 'resources/js/pages/show.tsx'), page('<p>two</p>'));
		await expect(renderer(root, true)).rejects.toThrow('dist/pages is out of date');
	});
});
