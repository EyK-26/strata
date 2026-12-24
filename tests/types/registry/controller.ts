/** Imports no routes file; its links are checked against the names the routes files register. */
import type { Context } from '@getstrata/bootstrap/routes';

export class LinkController {
	show({ params, url }: Context<{ params: { id: string } }>) {
		// @ts-expect-error No route has this name.
		url('missing');
		// @ts-expect-error The path needs its parameter.
		url('link');

		return { self: url('link', { id: params.id }), api: url('api.link', { id: params.id }) };
	}
}
