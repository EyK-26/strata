/** Imports no routes file; its links are checked against the names the routes files register. */
import type { Context, ModuleServices } from '#bootstrap/routes';

export class LinkController {
	show({ params, url }: Context<{ params: { id: string } }>) {
		// @ts-expect-error No route has this name.
		url('missing');
		// @ts-expect-error The path needs its parameter.
		url('link');

		return { self: url('link', { id: params.id }), api: url('api.link', { id: params.id }) };
	}
}

export function signedLinks({ signedUrl }: ModuleServices, id: string) {
	// @ts-expect-error No route has this name.
	signedUrl('missing', { expiresIn: 60 });
	// @ts-expect-error The path needs its parameter.
	signedUrl('link', { expiresIn: 60 });
	// @ts-expect-error A link has a lifetime.
	signedUrl('link', { params: { id } });

	return signedUrl('api.link', { params: { id }, query: { as: 'pdf' }, expiresIn: 60 });
}
