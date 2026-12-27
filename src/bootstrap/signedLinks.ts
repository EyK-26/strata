/** `services.url()` and `services.signedUrl()`: absolute links to named routes. */
import { absoluteTemporarySignedUrl, queryParameters } from '#core/http/signedUrl';
import { currentTenant, currentWorkspaceHost } from '#core/tenant/tenantContext';

import type { AbsoluteUrlFor, SignedUrlFor } from './router/types';
import type { RouteValue } from './router/urls';
import type { WorkspaceOrigin } from './workspaceOrigin';

/** What the application signs links with and where they lead. */
interface LinkSettings {
	/** The key `signed: true` routes check. */
	readonly secret: string;
	readonly appUrl: string;
	/** The method to sign for; null for a route not declared signed, undefined for no route. */
	linkMethod(name: string): string | null | undefined;
	/** Present in an application with workspaces. */
	readonly workspaceOrigin?: WorkspaceOrigin;
}

/** A method, so that a `url` typed by the registered route names is one too. */
interface RouteNames {
	url(name: string, params?: Readonly<Record<string, RouteValue>>): string;
}

/** The workspace a link is made in, and the origin that serves it. */
async function linkTarget({ appUrl, workspaceOrigin }: LinkSettings) {
	if (!workspaceOrigin) {
		return { workspace: undefined, origin: appUrl };
	}

	const tenant = currentTenant();

	if (!tenant) {
		throw new Error(
			'A link is made inside a workspace: use withWorkspace(id, ...) or a job with tenantScope "database".',
		);
	}

	const origin = await workspaceOrigin(tenant, currentWorkspaceHost(tenant.id));

	return { workspace: tenant.id, origin: origin.href };
}

/** Absolute links to the routes `url` names. */
function absoluteUrls(routes: RouteNames, links: LinkSettings): AbsoluteUrlFor {
	return async (
		name: string,
		options: Readonly<{
			params?: Readonly<Record<string, RouteValue>>;
			query?: Readonly<Record<string, RouteValue>>;
		}> = {},
	) => {
		// `url` refuses a name that is not registered.
		const path = routes.url(name, options.params);

		const query = queryParameters(options.query ?? {});

		const { origin } = await linkTarget(links);

		return `${origin.replace(/\/$/, '')}${path}${query.size ? `?${query}` : ''}`;
	};
}

/** Signed links to the routes `url` names. */
function signedUrls(routes: RouteNames, links: LinkSettings): SignedUrlFor {
	return async (
		name: string,
		options: Readonly<{
			expiresIn: number;
			params?: Readonly<Record<string, RouteValue>>;
			query?: Readonly<Record<string, RouteValue>>;
		}>,
	) => {
		const method = links.linkMethod(name);

		if (method === null) {
			throw new Error(`Route "${name}" is not declared signed: true.`);
		}

		// `url` refuses a name that is not registered.
		const path = routes.url(name, options.params);

		const { workspace, origin } = await linkTarget(links);

		return absoluteTemporarySignedUrl(
			path,
			options.expiresIn,
			options.query,
			origin,
			links.secret,
			{
				workspace,
				method,
			},
		);
	};
}

export type { LinkSettings };
export { absoluteUrls, signedUrls };
