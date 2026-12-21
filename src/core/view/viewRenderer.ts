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

/**
 * Page name → the props its template reads. The default accepts any name with any props; an
 * app that passes its own map to `withPages` gets the names and props checked at each render.
 */
type ViewPages = Record<string, Record<string, unknown>>;

/** The names a renderer accepts: any string for an open map, the listed names otherwise. */
type ViewPageName<Pages> = string extends keyof Pages ? string : Extract<keyof Pages, string>;

/** Props are optional only when the page needs none. */
type ViewRenderArgs<Pages, Name extends string> = Name extends keyof Pages
	? Partial<Pages[Name]> extends Pages[Name]
		? [data?: Pages[Name] & object, options?: ViewResponseOptions]
		: [data: Pages[Name] & object, options?: ViewResponseOptions]
	: [data?: Record<string, unknown>, options?: ViewResponseOptions];

/** The pages under `prefix/`, renamed without it; an open map stays open. */
type NamespacedViewPages<Pages, Prefix extends string> = string extends keyof Pages
	? Pages
	: {
			[Name in keyof Pages as Name extends `${Prefix}/${infer Rest}` ? Rest : never]: Pages[Name];
		};

interface NamespacedViewRenderer<Pages = ViewPages> {
	render<Name extends ViewPageName<Pages>>(
		name: Name,
		...args: ViewRenderArgs<Pages, Name>
	): Promise<Response>;
}

const HTML_TYPE = 'text/html; charset=utf-8';

const htmlHeaders = new Headers({ 'Content-Type': HTML_TYPE });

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
class ViewRenderer<Pages = ViewPages> {
	constructor(
		private readonly engine: ViewEngine,
		private readonly defaultLayout?: string | false,
	) {}

	/**
	 * The same engine and layout, with page names and props checked against `TypedPages`:
	 * `views.withPages<{ "orders/show": { order: Order } }>()`. Types only; rendering is unchanged.
	 */
	withPages<TypedPages>(): ViewRenderer<TypedPages> {
		return new ViewRenderer<TypedPages>(this.engine, this.defaultLayout);
	}

	/** Explicit template prefix; layout names and response contracts remain unchanged. */
	namespace<Prefix extends string>(
		prefix: Prefix,
		defaults: ViewNamespaceOptions = {},
	): NamespacedViewRenderer<NamespacedViewPages<Pages, Prefix>> {
		validateRelativeViewName(prefix);
		const defaultHeaders = new Headers(defaults.headers);

		const responseHeaders = (headers?: ConstructorParameters<typeof Headers>[0]): Headers => {
			const merged = new Headers(defaultHeaders);

			if (headers === undefined) {
				return merged;
			}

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
			render: async (name: string, data?: object, options: ViewResponseOptions = {}) =>
				this.page(qualify(name), data, { ...options, headers: responseHeaders(options.headers) }),
		};
	}

	render<Name extends ViewPageName<Pages>>(
		name: Name,
		...args: ViewRenderArgs<Pages, Name>
	): Promise<Response>;
	render(name: string, data?: object, options?: ViewResponseOptions): Promise<Response> {
		return this.page(name, data, options);
	}

	private async page(
		name: string,
		data: object = {},
		options: ViewResponseOptions = {},
	): Promise<Response> {
		const html = await this.engine.render(name, data, {
			request: options.request,
			layout: options.layout ?? this.defaultLayout,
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
export type {
	NamespacedViewPages,
	NamespacedViewRenderer,
	ViewNamespaceOptions,
	ViewPageName,
	ViewPages,
	ViewRenderArgs,
	ViewResponseOptions,
};
export { ViewRenderer };
