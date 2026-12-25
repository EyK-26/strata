import type { PageRenderer, RenderContext } from '../../src/bootstrap/react/renderer';

/** A `createRenderer` of the view provider that renders with a function, without page files. */
export function fakePageRenderer(
	render: (name: string, data: object, context: RenderContext) => string | Promise<string>,
): () => Promise<PageRenderer> {
	return async () => ({
		render: async (page, data, context) =>
			render(typeof page === 'string' ? page : page.name, data, context),
		has: () => true,
		asset: () => new Response(null, { status: 404 }),
	});
}
