/**
 * Every account route of an application with users, built from its auth configuration and
 * registered by `defineApplication`. Applications declare only their own routes.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { type FrontendMode, isViewsMode } from '@getstrata/core/runtime/frontendMode';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view/tokens';

import { bootRefusal } from '../bootRefusal';
import type { AppDependencies, AppRouteMap } from '../contracts';
import { createHttpKernel } from '../httpKernel';
import { composeRouteMaps } from '../routeCompiler';

import { accountApiRoutes, scimRoutes } from './accountApiRoutes';
import { accountBrowserRoutes, accountPages } from './accountBrowserRoutes';
import type { AccountConfig, AccountServices } from './accounts';
import { passkeyRoutes, passkeyScriptRoutes } from './passkeyRoutes';

/** What the auth configuration turns on, as the route tables read it. */
export interface AccountRouteFeatures {
	readonly cookie: boolean;
	readonly token: boolean;
	/** The application has browser account pages: a session guard and server views. */
	readonly htmlAuth: boolean;
	readonly rls: boolean;
	readonly workspace: boolean;
	readonly mfa: boolean;
	readonly emailVerification: boolean;
	readonly passkeys: boolean;
	readonly github: boolean;
	readonly oidc: boolean;
	readonly saml: boolean;
	readonly scim: boolean;
}

export interface AccountRouteOptions {
	readonly frontend: FrontendMode;
	/** The application directory, where its pages live. */
	readonly root: string;
}

/** Pages are application-owned: a missing one fails the boot rather than the request. */
function assertAccountPages(root: string, features: AccountRouteFeatures): void {
	const pages = join(root, 'resources/js/Pages');

	// An application with its own page registry keeps no page files here.
	if (!existsSync(pages)) {
		return;
	}

	const missing = accountPages(features).filter(
		(page) => !existsSync(join(pages, 'Auth', `${page}.tsx`)),
	);

	if (missing.length) {
		throw bootRefusal(
			`Create ${missing.map((page) => `resources/js/Pages/Auth/${page}.tsx`).join(', ')}: the account routes render these pages.`,
		);
	}
}

export function buildAccountRoutes(
	dependencies: AppDependencies,
	services: AccountServices<AccountConfig>,
	features: AccountRouteFeatures,
	{ frontend, root }: AccountRouteOptions,
): AppRouteMap {
	const pages = features.htmlAuth && isViewsMode(frontend);

	if (pages) {
		assertAccountPages(root, features);
	}

	const kernel = createHttpKernel(dependencies);

	const maps = [
		{ name: 'account API', routes: accountApiRoutes(kernel, services, features) },
		...(features.passkeys
			? [{ name: 'passkeys', routes: passkeyRoutes(kernel, services, features) }]
			: []),
		...(features.scim ? [{ name: 'SCIM', routes: scimRoutes(kernel, services) }] : []),
	];

	if (pages) {
		const views = dependencies.container
			.resolve(CORE_VIEW_RENDERER_TOKEN)
			.namespace('auth', { headers: { 'Cache-Control': 'private, no-store' } });

		maps.push({
			name: 'account pages',
			routes: accountBrowserRoutes(kernel, services, features, views),
		});

		if (features.passkeys) {
			maps.push({ name: 'passkey script', routes: passkeyScriptRoutes(kernel) });
		}
	}

	return composeRouteMaps(...maps);
}
