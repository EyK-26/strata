import { csrfTokenOptionsFromEnvironment } from '@getstrata/core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '@getstrata/core/http/flashSession';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { isViewsMode, parseFrontendMode } from '@getstrata/core/runtime/frontendMode';
import type {
	PageRenderer,
	ViewEngine,
	WebErrorViewOptions,
	WebLayoutDataOptions,
} from '@getstrata/core/view';
import {
	createWebErrorView,
	createWebLayoutDataResolver,
	errorTemplateName,
	ViewRenderer,
} from '@getstrata/core/view';
import {
	CORE_VIEW_RENDERER_TOKEN,
	CORE_VIEW_TOKEN,
	CORE_WEB_ERROR_VIEW_TOKEN,
} from '@getstrata/core/view/tokens';

import type { AssemblyStep } from './application/assembly';
import { routeUrls } from './router/registry';

interface ViewProviderOptions {
	env?: Readonly<Record<string, string | undefined>>;
	enabled?: boolean;
	renderPage?: PageRenderer;
	data?: WebLayoutDataOptions;
	error?: WebErrorViewOptions;
}

/** Captures the page renderer and shared data once, before registration or request execution. */
function createViewProvider(options: ViewProviderOptions = {}): AssemblyStep {
	const env = { ...options.env };

	const enabled = options.enabled ?? isViewsMode(parseFrontendMode(env.FRONTEND_MODE));

	const renderPage = options.renderPage;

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
		register({ container }) {
			if (!enabled) {
				return;
			}

			if (!renderPage) {
				throw new Error(
					'React pages require a renderPage function: export one from resources/js/render.tsx.',
				);
			}

			const shared = createWebLayoutDataResolver(container, data);

			const engine: ViewEngine = {
				async render(name, props, options) {
					const request = options?.request ?? currentRequestMeta().request;

					// Pages link to routes by name.
					const url = routeUrls(() => container);

					// Outside a request, such as in a mail body, there is no visitor to show.
					const layout = await shared(request, request ? undefined : null);

					return renderPage(name, { ...props, ...layout, url });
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
							const meta = currentRequestMeta();

							const presentation = input.request === meta.request ? meta.presentation : undefined;

							const user = presentation?.user;

							const layout = await shared(
								input.request,
								user
									? {
											id: Number(user.id),
											name: user.name ?? '',
											email: user.email ?? '',
											role: user.role ?? 'member',
											abilities: user.abilities ?? [],
										}
									: null,
							);

							return renderPage(errorTemplateName(input.status), {
								...layout,
								url: routeUrls(() => container),
								layout: { title: input.title },
								status: input.status,
								title: input.title,
								message: input.message,
								errors: input.errors ?? {},
								membershipRequired: presentation?.membershipRequired === true,
							});
						}),
				}),
			);
		},
	};
}

export type { ViewProviderOptions };
export { CORE_VIEW_TOKEN, createViewProvider };
