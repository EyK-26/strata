import type { ViewEngine } from './viewEngine';

interface ViewResponseOptions {
	layout?: string | false;
	request?: Request;
	status?: number;
	statusText?: string;
	headers?: ConstructorParameters<typeof Headers>[0];
}

interface ViewNamespaceOptions {
	/** Copied response defaults. Per-render headers override defaults with the same name. */
	headers?: ConstructorParameters<typeof Headers>[0];
}

interface NamespacedViewRenderer {
	render: ViewRenderer['render'];
}

function validateRelativeViewName(name: string): void {
	if (
		!/^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(name) ||
		name.split('/').some((part) => part === '.' || part === '..')
	) {
		throw new TypeError(
			'View namespace and names must be relative template paths without dot segments.',
		);
	}
}

/** App-owned renderer; request data stays in the engine's async resolver. */
class ViewRenderer {
	constructor(
		private readonly engine: ViewEngine,
		private readonly defaultLayout?: string | false,
	) {}

	/** Explicit template prefix; layout names and response contracts remain unchanged. */
	namespace(prefix: string, defaults: ViewNamespaceOptions = {}): NamespacedViewRenderer {
		validateRelativeViewName(prefix);
		const defaultHeaders = new Headers(defaults.headers);

		const responseHeaders = (headers?: ConstructorParameters<typeof Headers>[0]): Headers => {
			const merged = new Headers(defaultHeaders);

			const overrides = new Headers(headers);

			for (const [name, value] of overrides) {
				if (name !== 'set-cookie') {
					merged.set(name, value);
				}
			}

			if (overrides.has('set-cookie')) {
				merged.delete('set-cookie');
				for (const cookie of overrides.getSetCookie()) {
					merged.append('set-cookie', cookie);
				}
			}

			return merged;
		};

		const qualify = (name: string) => {
			validateRelativeViewName(name);

			return `${prefix}/${name}`;
		};

		return {
			render: async (name, data, options = {}) =>
				this.render(qualify(name), data, { ...options, headers: responseHeaders(options.headers) }),
		};
	}

	async render(
		name: string,
		data: Record<string, unknown> = {},
		options: ViewResponseOptions = {},
	): Promise<Response> {
		const html = await this.engine.render(name, data, {
			request: options.request,
			layout: options.layout ?? this.defaultLayout,
		});

		const headers = new Headers(options.headers);

		headers.set('Content-Type', 'text/html; charset=utf-8');

		return new Response(html, {
			status: options.status ?? 200,
			statusText: options.statusText,
			headers,
		});
	}
}

export { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view/tokens';
export type {
	NamespacedViewRenderer,
	ViewNamespaceOptions,
	ViewResponseOptions,
};
export { ViewRenderer };
