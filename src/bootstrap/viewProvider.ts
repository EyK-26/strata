import { LOGGER_TOKEN } from '#core/contracts/serviceTokens';
import { service, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { runWithLogger } from '#core/logging/logger';
import { isProductionEnv } from '#core/runtime/appEnv';
import { CORE_VIEW_RENDERER_TOKEN, CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';
import type { PageReference, ViewRenderer, ViewResponseOptions } from '#core/view/viewRenderer';
import {
	createWebErrorView,
	errorTemplateName,
	renderKernelErrorChrome,
} from '#core/view/webErrorView';

import { accountFormRoute } from './auth/accountFormRoutes';
import { createLayoutData } from './layoutData';
import type { PageRenderer, PageRendererOptions } from './react/renderer';
import { namedRoute } from './router/registry';

/** Loaded with the first application that has pages: it needs React, which an API does not. */
async function pageRenderer(options: PageRendererOptions): Promise<PageRenderer> {
	const { createPageRenderer } = await import('./react/renderer');

	return createPageRenderer(options);
}

/** What serves the scripts of the pages that hydrate. */
const PAGE_ASSETS_TOKEN = createServiceToken<PageRenderer['asset']>('strata.pageAssets');

const PAGE_RENDERER_TOKEN = createServiceToken<PageRenderer>('strata.pageRenderer');

const HTML_TYPE = 'text/html; charset=utf-8';

const htmlHeaders = new Headers({ 'Content-Type': HTML_TYPE });

/** The HTML of a page, with what its layout is given. */
type PageDocument = (
	page: PageReference,
	data: object,
	options: ViewResponseOptions,
) => Promise<string>;

/** Pages as responses, which are HTML whatever headers the caller adds. */
function pageResponses(document: PageDocument): ViewRenderer {
	return {
		async render(page, data = {}, options = {}) {
			const html = await document(page, data, options);

			let headers = htmlHeaders;

			if (options.headers !== undefined) {
				headers = new Headers(options.headers);
				headers.set('Content-Type', HTML_TYPE);
			}

			return new Response(html, { status: options.status ?? 200, headers });
		},
	};
}

interface ViewServiceOptions {
	env: Readonly<Record<string, string | undefined>>;
	/** The application's directory, which holds `resources/js`. */
	root: string;
	/** Whether this boot answers HTTP, where a missing page build must be refused at once. */
	serving: boolean;
	/** The object the application's routes are named under. */
	routes: object;
	/** What every layout is given besides the request's own values. */
	shared?: Readonly<Record<string, unknown>>;
}

/** What the page renderer of one boot is made with. */
function pageRendererOptions({
	env,
	root,
	serving,
	routes,
}: ViewServiceOptions): PageRendererOptions {
	return {
		root,
		serving,
		production: isProductionEnv(env),
		recording: env.APP_ENV === 'test',
		route: (name) => namedRoute(routes, name),
	};
}

/** The pages of an application: their renderer, responses and error pages. */
function createViewServices(options: ViewServiceOptions): readonly ServiceDeclaration[] {
	const { env, shared } = options;

	const settings = pageRendererOptions(options);

	const layoutData = createLayoutData(
		{
			csrf: csrfTokenOptionsFromEnvironment(env),
			flash: flashSessionOptionsFromEnvironment(env),
		},
		{ appName: env.APP_NAME?.trim() || 'Strata', ...shared },
	);

	const documents =
		(renderer: PageRenderer): PageDocument =>
		(page, data, { request = currentRequestMeta().request, layout, form }) => {
			const values = layoutData(request);

			return renderer.render(page, data, {
				csrfToken: String(values.csrfToken),
				form,
				layoutData: values,
				layout,
				// The layout may post to an account route on an error page too, such as sign out.
				route: (name) => accountFormRoute(request, name),
			});
		};

	return [
		// Loading the pages warns about them, in the application's log.
		service(PAGE_RENDERER_TOKEN, {
			dependencies: [LOGGER_TOKEN],
			create: (logger) => runWithLogger(logger, () => pageRenderer(settings)),
		}),
		service(PAGE_ASSETS_TOKEN, {
			dependencies: [PAGE_RENDERER_TOKEN],
			create: (renderer) => renderer.asset,
		}),
		service(CORE_VIEW_RENDERER_TOKEN, {
			dependencies: [PAGE_RENDERER_TOKEN],
			create: (renderer) => pageResponses(documents(renderer)),
		}),
		service(CORE_WEB_ERROR_VIEW_TOKEN, {
			dependencies: [PAGE_RENDERER_TOKEN],
			create: (renderer) => {
				const document = documents(renderer);

				return createWebErrorView({
					async render({ status, title, message, errors = {}, request }) {
						const specific = errorTemplateName(status);

						const name = renderer.has(specific) ? specific : 'errors/error';

						if (!renderer.has(name)) {
							return renderKernelErrorChrome({ status, title, message, errors, request });
						}

						return document(
							name,
							{ status, title, message, errors },
							{ request, layout: { title } },
						);
					},
				});
			},
		}),
	];
}

export {
	createViewServices,
	PAGE_ASSETS_TOKEN,
	PAGE_RENDERER_TOKEN,
	pageRendererOptions,
	pageResponses,
};
