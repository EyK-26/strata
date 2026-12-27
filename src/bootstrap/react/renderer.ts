/** Server rendering of the pages under `resources/js/pages`, and the files their browser needs. */
import { join, relative } from 'node:path';

import type { FunctionComponent, ReactNode } from 'react';

import { NotFoundError } from '#core/errors/http';
import { requestPrefersJson } from '#core/http/contentNegotiation';
import type { FormState } from '#core/http/formState';
import { errorResponse } from '#core/http/response';
import { currentLanguage } from '#core/language/language';
import { appLogger } from '#core/logging/logger';
import type { PageReference } from '#core/view/viewRenderer';

import { type PageRoute, type PageState, withPageState } from '../react';

import { recordPage } from './assertPage';
import { buildPages, loadPages, type PageBuild, type PageModule, readPageBuild } from './build';
import type { SerializedState } from './hydrate';

const ASSET_PREFIX = '/_strata/pages/';

const INTERACTIVE = /\b(?:useState|useReducer|useEffect|useLayoutEffect)\s*\(|\son[A-Z]\w*=\{/;

interface RenderContext {
	readonly csrfToken: string;
	/** What a refused form post from this page left. */
	readonly form?: FormState;
	/** For the layout alone; a page never sees it. */
	readonly layoutData?: Readonly<Record<string, unknown>>;
	/** The `layout` options of `view()`; `false` renders the page without the layout. */
	readonly layout?: false | Readonly<Record<string, unknown>>;
	/** Routes of this request alone, looked up before those of the application. */
	route?(name: string): PageRoute | undefined;
}

interface PageRendererOptions {
	/** The application's directory. */
	readonly root: string;
	/** Production serves what `strata build` wrote; everything else builds in memory. */
	readonly production: boolean;
	/** Refuse a missing or stale build now, not at the first page that needs it. */
	readonly serving?: boolean;
	/** Remember what each document was rendered from, for `assertPage`. */
	readonly recording?: boolean;
	/** The method and path of a route, for `useForm` and `route`. */
	route(name: string): PageRoute | undefined;
}

interface PageRenderer {
	/** A page of the application, given as its component, or one the framework names. */
	render(page: PageReference, data: object, context: RenderContext): Promise<string>;
	/** Whether there is a page file of this name. */
	has(name: string): boolean;
	/** The response for a request under `/_strata/pages/`. */
	asset(request: Request): Response;
}

/** Whether an `Accept-Encoding` header takes gzip: named, and not with `q=0`. */
function acceptsGzip(header: string | null): boolean {
	return (header ?? '').split(',').some((entry) => {
		const [coding, ...parameters] = entry.split(';').map((part) => part.trim().toLowerCase());

		return coding === 'gzip' && !parameters.some((parameter) => /^q=0(\.0*)?$/.test(parameter));
	});
}

/** JSON values alone, so that the server and the browser render the same ones. */
function assertJson(page: string, value: unknown, path: string, depth = 0): void {
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'boolean' ||
		Number.isFinite(value)
	) {
		return;
	}

	const refuse = (): never => {
		const made = value instanceof Date ? 'a Date; send a string' : 'not plain JSON data';

		throw new TypeError(`Page "${page}" hydrates: ${path} is ${made}.`);
	};

	if (typeof value !== 'object' || depth > 64 || 'toJSON' in value) {
		refuse();
	}

	const prototype = Object.getPrototypeOf(value);

	if (!Array.isArray(value) && prototype !== null && prototype !== Object.prototype) {
		refuse();
	}

	for (const [key, child] of Object.entries(value)) {
		assertJson(page, child, `${path}.${key}`, depth + 1);
	}
}

function scriptJson(value: unknown): string {
	return JSON.stringify(value).replaceAll('<', '\\u003c');
}

interface Loaded {
	readonly byName: ReadonlyMap<string, PageModule>;
	readonly byComponent: ReadonlyMap<unknown, PageModule>;
	readonly layout?: FunctionComponent<Record<string, unknown>>;
}

/** The application's React, the one its pages import. */
async function applicationReact(root: string) {
	const react: typeof import('react') = await import(Bun.resolveSync('react', root));

	const server: typeof import('react-dom/server') = await import(
		Bun.resolveSync('react-dom/server', root)
	);

	return { react, server };
}

async function load({ root, production }: PageRendererOptions): Promise<Loaded> {
	const pages = await loadPages(root);

	const layoutFile = join(root, 'resources/js/layout.tsx');

	const layout = (await Bun.file(layoutFile).exists())
		? (await import(layoutFile)).default
		: undefined;

	const byComponent = new Map<unknown, PageModule>();

	for (const page of pages) {
		if (!byComponent.has(page.component)) {
			byComponent.set(page.component, page);
		}

		if (!production && !page.hydrate && INTERACTIVE.test(await Bun.file(page.file).text())) {
			appLogger.warn(
				`${relative(root, page.file)} handles events or state but does not run in the browser. Add "export const hydrate = true;".`,
			);
		}
	}

	return { byName: new Map(pages.map((page) => [page.name, page])), byComponent, layout };
}

/** Loads every page, and in production checks the browser build, before the first request. */
async function createPageRenderer(options: PageRendererOptions): Promise<PageRenderer> {
	const { root, production } = options;

	const loaded = await load(options);

	const { layout } = loaded;

	let built: PageBuild | undefined;

	let building: Promise<PageBuild> | undefined;

	const browserBuild = async () => {
		building ??= production ? readPageBuild(root) : buildPages(root);

		try {
			built ??= await building;
		} catch (error) {
			building = undefined;
			throw error;
		}

		return built;
	};

	if (production && options.serving && [...loaded.byName.values()].some((page) => page.hydrate)) {
		await browserBuild();
	}

	let application: ReturnType<typeof applicationReact> | undefined;

	const html = async (
		page: PageModule,
		data: object,
		{ csrfToken, form, layoutData, layout: layoutOptions, route: ownRoute }: RenderContext,
	) => {
		application ??= applicationReact(root);
		const { react, server } = await application;

		const props: Record<string, unknown> = { ...data };

		const resolve = ownRoute
			? (name: string) => ownRoute(name) ?? options.route(name)
			: options.route;

		const language = currentLanguage();

		let state: PageState = {
			csrfToken,
			language,
			route: resolve,
			posted: form?.posted,
			errors: form?.errors ?? {},
			old: form?.old ?? {},
		};

		let shown = props;

		const scripts: ReactNode[] = [];

		if (page.hydrate) {
			assertJson(page.name, props, 'data');

			const current = await browserBuild();

			const entry = current.pages[page.name];

			if (!entry) {
				throw new Error(`The page build holds no script for "${page.name}".`);
			}

			const routes: Record<string, PageRoute> = {};

			for (const name of entry.routes) {
				const found = resolve(name);

				if (found) {
					routes[name] = found;
				}
			}

			const { route: _resolve, ...rest } = state;

			const json = scriptJson({ ...rest, props, routes } satisfies SerializedState);

			// The server renders what the browser will read. The data is parsed on its own: the
			// rest of the state holds the whole language file.
			shown = JSON.parse(JSON.stringify(props));
			state = {
				...state,
				route: (name) => (Object.hasOwn(routes, name) ? routes[name] : undefined),
			};
			scripts.push(
				react.createElement('script', {
					key: 'state',
					id: 'strata-state',
					type: 'application/json',
					dangerouslySetInnerHTML: { __html: json },
				}),
				react.createElement('script', {
					key: 'entry',
					type: 'module',
					src: `${ASSET_PREFIX}${entry.script}`,
				}),
			);
		}

		const pageHtml = withPageState(state, () =>
			server.renderToString(react.createElement(page.component, shown)),
		);

		const body = react.createElement(
			react.Fragment,
			null,
			react.createElement('div', {
				id: 'strata-page',
				dangerouslySetInnerHTML: { __html: pageHtml },
			}),
			...scripts,
		);

		// The layout is static HTML around the page: nothing it is given reaches the browser's code.
		const document =
			layout && layoutOptions !== false
				? react.createElement(layout, { ...layoutData, ...layoutOptions }, body)
				: react.createElement(
						'html',
						{ lang: language.tag },
						react.createElement(
							'head',
							null,
							react.createElement('meta', { charSet: 'utf-8' }),
							react.createElement('meta', {
								name: 'viewport',
								content: 'width=device-width, initial-scale=1',
							}),
						),
						react.createElement('body', null, body),
					);

		// The layout sees the route names too, and runs on the server alone.
		return `<!DOCTYPE html>${withPageState({ ...state, route: resolve }, () =>
			// Its own ids: the page inside was rendered apart, as the browser will render it.
			server.renderToStaticMarkup(document, { identifierPrefix: 'layout-' }),
		)}`;
	};

	return {
		render(reference, data, context) {
			const page =
				typeof reference === 'string'
					? loaded.byName.get(reference)
					: loaded.byComponent.get(reference);

			if (page) {
				const document = html(page, data, context);

				return options.recording
					? document.then((text) => {
							recordPage(text, { component: page.component, data });

							return text;
						})
					: document;
			}

			return Promise.reject(
				new Error(
					typeof reference === 'string'
						? `No page file resources/js/pages/${reference}.tsx.`
						: `view(${reference.name || 'component'}): no file under resources/js/pages default-exports it.`,
				),
			);
		},
		has: (name) => loaded.byName.has(name),
		asset(request) {
			const { pathname } = new URL(request.url);

			const name = pathname.startsWith(ASSET_PREFIX) ? pathname.slice(ASSET_PREFIX.length) : '';

			const file = built?.files.get(name);

			if (!file) {
				return requestPrefersJson(request)
					? errorResponse(new NotFoundError(), request, false)
					: new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
			}

			const compressed = built?.compressed.get(name);

			const gzip = compressed && acceptsGzip(request.headers.get('accept-encoding'));

			return new Response(gzip ? compressed : file, {
				headers: {
					'content-type': 'text/javascript; charset=utf-8',
					'cache-control': 'public, max-age=31536000, immutable',
					'x-content-type-options': 'nosniff',
					...(compressed ? { vary: 'Accept-Encoding' } : {}),
					...(gzip ? { 'content-encoding': 'gzip' } : {}),
				},
			});
		},
	};
}

export type { PageRenderer, PageRendererOptions, RenderContext };
export { createPageRenderer };
