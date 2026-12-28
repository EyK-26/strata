import type { Server } from 'bun';

import { resolveHttpResponsePolicy } from '#bootstrap/httpResponsePolicy';
import { createTransport } from '#bootstrap/web/server';

import { defined } from './defined';
import { publicRoute } from './openServer';

type EnterOptions = {
	readonly maxBodyBytes?: number;
	/** The registered template the route is served under; every path when omitted. */
	readonly template?: string;
	/** The socket peer of every request. */
	readonly address?: string;
};

function transportOf(routes: Readonly<Record<string, unknown>>, maxBodyBytes?: number) {
	const policy = resolveHttpResponsePolicy({});

	return createTransport(
		{
			// The response deadline is left off, so that no test races a timer.
			deadlineMs: false,
			policy: maxBodyBytes === undefined ? policy : { ...policy, maxBodyBytes },
			routes: routes as never,
		},
		{ socket: false, active: new Set(), isStopping: () => false },
	);
}

/** Calls a route as the server does: with the request metadata, the body limit and the log. */
export function enterTransport<T extends Request = Request>(
	route: (request: T) => Response | Promise<Response>,
	{ maxBodyBytes, template, address }: EnterOptions = {},
): (request: T) => Promise<Response> {
	const path = template ?? '/*';

	const served = publicRoute(route);

	const enter = defined(
		transportOf(
			{
				[path]:
					template === undefined
						? served
						: { GET: served, POST: served, PUT: served, PATCH: served, DELETE: served },
			},
			maxBodyBytes,
		).handlers[path],
	);

	const server =
		address === undefined
			? undefined
			: // Only the members the transport reads of a server.
				({ requestIP: () => ({ address }), timeout: () => {} } as unknown as Server<unknown>);

	return async (request) => await enter(request, server);
}
