/**
 * Every account route of an application with users, built from its auth configuration and
 * registered by `defineApplication`. Applications declare only their own routes.
 */
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';

import { type FrontendMode, isViewsMode } from '#core/runtime/frontendMode';
import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/tokens';

import { bootRefusal } from '../bootRefusal';
import type { AppDependencies } from '../contracts';
import type { HttpKernel } from '../httpKernel';
import type { RouteSource } from '../routeCompiler';

import { accountApiRoutes, scimRoutes } from './accountApiRoutes';
import { accountBrowserRoutes, accountPages } from './accountBrowserRoutes';
import type { AccountViews } from './accountPageController';
import type { AccountConfig, AccountServices } from './accounts';
import { passkeyRoutes, passkeyScriptRoutes } from './passkeyRoutes';

/** What the auth configuration turns on, as the route tables read it. */
export interface AccountRouteFeatures {
	readonly cookie: boolean;
	readonly token: boolean;
	/** The application has browser account pages: a session guard and server views. */
	readonly htmlAuth: boolean;
	readonly rls: boolean;
	readonly mfa: boolean;
	readonly emailVerification: boolean;
	readonly passkeys: boolean;
	readonly github: boolean;
	readonly oidc: boolean;
	readonly saml: boolean;
	readonly scim: boolean;
}

interface AccountRouteOptions {
	readonly frontend: FrontendMode;
	/** The application directory, where its pages live. */
	readonly root: string;
}

/** Pages are application-owned: a missing one fails the boot rather than the request. */
function assertAccountPages(root: string, features: AccountRouteFeatures): void {
	const directory = join(root, 'resources/js/pages/auth');

	const files = accountPages(features).map((page) => join(directory, `${page}.tsx`));

	const missing = files.filter((file) => !existsSync(file));

	if (missing.length) {
		throw bootRefusal(
			`Create ${missing.map((file) => relative(root, file)).join(', ')}: the account routes render these pages.`,
		);
	}
}

export function buildAccountRoutes(
	dependencies: AppDependencies,
	kernel: HttpKernel,
	services: AccountServices<AccountConfig>,
	features: AccountRouteFeatures,
	{ frontend, root }: AccountRouteOptions,
): RouteSource[] {
	const pages = features.htmlAuth && isViewsMode(frontend);

	if (pages) {
		assertAccountPages(root, features);
	}

	const sources: RouteSource[] = [
		{ name: 'account API', routes: accountApiRoutes(kernel, services, features) },
		...(features.passkeys
			? [{ name: 'passkeys', routes: passkeyRoutes(kernel, services, features) }]
			: []),
		...(features.scim ? [scimRoutes(kernel, services)] : []),
	];

	if (pages) {
		const renderer = dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN);

		const views: AccountViews = {
			render: (name, data, options) =>
				renderer.render(`auth/${name}`, data, {
					...options,
					headers: { 'Cache-Control': 'private, no-store' },
				}),
		};

		sources.push({
			name: 'account pages',
			routes: accountBrowserRoutes(kernel, services, features, views),
		});

		if (features.passkeys) {
			sources.push({
				name: 'passkey script',
				routes: passkeyScriptRoutes(kernel, services.config.appUrl, features.rls),
			});
		}
	}

	return sources;
}
