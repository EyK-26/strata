import { createServiceToken } from '#core/contracts/token';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { isProductionEnv } from '#core/runtime/appEnv';
import { isViewsMode, parseFrontendMode } from '#core/runtime/frontendMode';
import type { ViewEngine, WebErrorViewOptions, WebLayoutDataOptions } from '#core/view/index';
import {
	createWebErrorView,
	createWebLayoutDataResolver,
	errorTemplateName,
	renderKernelErrorChrome,
	ViewRenderer,
} from '#core/view/index';
import {
	CORE_VIEW_RENDERER_TOKEN,
	CORE_VIEW_TOKEN,
	CORE_WEB_ERROR_VIEW_TOKEN,
} from '#core/view/tokens';

import type { AssemblyStep } from './application/assembly';
import { accountFormRoute } from './auth/accountFormRoutes';
import type { PageRenderer, PageRendererOptions } from './react/renderer';
import { namedRoute } from './router/registry';

/** Loaded with the first application that has pages: it needs React, which an API does not. */
async function pageRenderer(options: PageRendererOptions): Promise<PageRenderer> {
	const { createPageRenderer } = await import('./react/renderer');

	return createPageRenderer(options);
}

/** What serves the scripts of the pages that hydrate. */
const PAGE_ASSETS_TOKEN = createServiceToken<PageRenderer['asset']>('strata.pageAssets');

interface ViewProviderOptions {
	env?: Readonly<Record<string, string | undefined>>;
	enabled?: boolean;
	/** The application's directory, which holds `resources/js`. */
	root?: string;
	/** Whether this boot answers HTTP, where a missing page build must be refused at once. */
	serving?: boolean;
	createRenderer?: (options: PageRendererOptions) => Promise<PageRenderer>;
	data?: WebLayoutDataOptions;
	error?: WebErrorViewOptions;
}

/**
 * The account a layout shows, on pages and error pages alike: the one the request established
 * for display. One that is no member of the workspace has no role.
 */
function displayedUser(request: Request | undefined) {
	const meta = currentRequestMeta();

	const user = request && request === meta.request ? meta.presentation?.user : undefined;

	if (!user) {
		return null;
	}

	return {
		id: user.id,
		name: user.name ?? '',
		email: user.email ?? '',
		role: user.role,
		abilities: user.abilities ?? [],
	};
}

/** Captures the page renderer and shared data once, before registration or request execution. */
function createViewProvider(options: ViewProviderOptions = {}): AssemblyStep {
	const env = { ...options.env };

	const enabled = options.enabled ?? isViewsMode(parseFrontendMode(env.FRONTEND_MODE));

	const { root = process.cwd(), serving = false, createRenderer = pageRenderer } = options;

	const appName = env.APP_NAME?.trim() || 'Strata';

	const extra = options.data?.extra;

	const defaults = { appName, currentOrganization: null, organizations: [] };

	const data = {
		...options.data,
		csrf: options.data?.csrf
			? { ...options.data.csrf }
			: enabled
				? csrfTokenOptionsFromEnvironment(env)
				: undefined,
		flash: options.data?.flash
			? { ...options.data.flash }
			: enabled
				? flashSessionOptionsFromEnvironment(env)
				: undefined,
		extra:
			typeof extra === 'function'
				? async (user: Record<string, unknown> | null) => ({ ...defaults, ...(await extra(user)) })
				: { ...defaults, ...extra },
	};

	const customErrorRender = options.error?.render;

	return {
		name: 'view',
		async register({ container }) {
			if (!enabled) {
				return;
			}

			const renderer = await createRenderer({
				root,
				serving,
				production: isProductionEnv(env),
				recording: env.APP_ENV === 'test',
				route: (name) => namedRoute(container, name),
			});

			container.set(PAGE_ASSETS_TOKEN, renderer.asset);

			const shared = createWebLayoutDataResolver(data);

			const engine: ViewEngine = {
				async render(page, props = {}, options) {
					const request = options?.request ?? currentRequestMeta().request;

					const layoutData = await shared(request, displayedUser(request));

					return renderer.render(page, props, {
						csrfToken: String(layoutData.csrfToken),
						form: options?.form,
						layoutData,
						layout: options?.layout,
						route: (name) => accountFormRoute(request, name),
					});
				},
			};

			container.set(CORE_VIEW_TOKEN, engine);
			container.set(CORE_VIEW_RENDERER_TOKEN, new ViewRenderer(engine));
			container.set(
				CORE_WEB_ERROR_VIEW_TOKEN,
				createWebErrorView({
					render:
						customErrorRender ??
						(async (input) => {
							const specific = errorTemplateName(input.status);

							const name = renderer.has(specific) ? specific : 'errors/error';

							if (!renderer.has(name)) {
								return renderKernelErrorChrome(input);
							}

							const layoutData = await shared(input.request, displayedUser(input.request));

							return renderer.render(
								name,
								{
									status: input.status,
									title: input.title,
									message: input.message,
									errors: input.errors ?? {},
								},
								{
									csrfToken: String(layoutData.csrfToken),
									layoutData,
									layout: { title: input.title },
									// The layout may post to an account route here too, such as sign out.
									route: (name) => accountFormRoute(input.request, name),
								},
							);
						}),
				}),
			);
		},
	};
}

export type { ViewProviderOptions };
export { CORE_VIEW_TOKEN, createViewProvider, PAGE_ASSETS_TOKEN };
