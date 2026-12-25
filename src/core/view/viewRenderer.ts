import type { PageReference, ViewEngine, ViewEngineOptions } from './viewEngine';

interface ViewResponseOptions extends ViewEngineOptions {
	status?: number;
	statusText?: string;
	headers?: ConstructorParameters<typeof Headers>[0];
}

const HTML_TYPE = 'text/html; charset=utf-8';

const htmlHeaders = new Headers({ 'Content-Type': HTML_TYPE });

/** App-owned renderer; request data stays in the engine's async resolver. */
class ViewRenderer {
	constructor(private readonly engine: ViewEngine) {}

	async render(
		page: PageReference,
		data: object = {},
		options: ViewResponseOptions = {},
	): Promise<Response> {
		const html = await this.engine.render(page, data, {
			request: options.request,
			layout: options.layout,
			form: options.form,
		});

		const overrides = options.headers;

		let headers = htmlHeaders;

		if (overrides !== undefined) {
			const supplied = new Headers(overrides);

			supplied.set('Content-Type', HTML_TYPE);
			headers = supplied;
		}

		return new Response(html, {
			status: options.status ?? 200,
			statusText: options.statusText,
			headers,
		});
	}
}

export { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view/tokens';
export type { ViewResponseOptions };
export { ViewRenderer };
