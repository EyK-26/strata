import type { ViewPageName, ViewPages, ViewRenderArgs, ViewRenderer } from './viewRenderer';

const pageHeader = 'X-Strata-Page';

const versionHeader = 'X-Strata-Version';

function validateVersion(version: string) {
	if (!/^[a-zA-Z0-9._-]{1,128}$/.test(version)) {
		throw new TypeError('Expected a bounded page asset version.');
	}
}

function privatePage(headers: Headers) {
	headers.set('Cache-Control', 'private, no-store');
	const vary = (headers.get('Vary') ?? '')
		.toLowerCase()
		.split(',')
		.map((field) => field.trim());

	for (const key of [pageHeader, versionHeader, 'Sec-Fetch-Site']) {
		if (!vary.includes('*') && !vary.includes(key.toLowerCase())) {
			headers.append('Vary', key);
		}
	}
}

/** Opt in at a controller boundary. Only pass JSON-safe props intended for browser disclosure. */
export function createPageResponder<Pages = ViewPages>(
	views: ViewRenderer<Pages>,
	version: string,
) {
	validateVersion(version);
	const html = views.withPages<ViewPages>();

	return async function page<Name extends ViewPageName<Pages>>(
		request: Request,
		name: Name,
		...args: ViewRenderArgs<Pages, Name>
	): Promise<Response> {
		const [props = {}, options] = args;

		const site = request.headers.get('Sec-Fetch-Site');

		if (
			request.method !== 'GET' ||
			request.headers.get(pageHeader) !== '1' ||
			(site && site !== 'same-origin') ||
			(options?.status ?? 200) !== 200
		) {
			const response = await html.render<string>(name, props, { ...options, request });

			privatePage(response.headers);

			return response;
		}

		const headers = new Headers(options?.headers);

		privatePage(headers);
		headers.set('X-Content-Type-Options', 'nosniff');
		headers.delete('Content-Length');
		headers.delete('Content-Type');
		headers.set(versionHeader, version);

		if (request.headers.get(versionHeader) !== version) {
			return new Response(null, { status: 409, headers });
		}

		headers.set(pageHeader, '1');

		return Response.json({ name, props, version }, { headers });
	};
}

/** A window subset keeps the module usable in server applications without DOM types. */
interface PageBrowser {
	readonly location: { readonly href: string; assign(url: string): void };
	readonly history: { pushState(data: null, unused: string, url: string): void };
	addEventListener(type: 'popstate', listener: () => void): void;
	removeEventListener(type: 'popstate', listener: () => void): void;
	fetch(url: string, init: RequestInit): Promise<Response>;
}

interface PageEnvelope {
	readonly name: string;
	readonly version: string;
	readonly props: Record<string, unknown>;
}

function validPage(value: unknown, version: string): value is PageEnvelope {
	return (
		typeof value === 'object' &&
		value !== null &&
		'version' in value &&
		value.version === version &&
		'name' in value &&
		typeof value.name === 'string' &&
		'props' in value &&
		typeof value.props === 'object' &&
		value.props !== null &&
		!Array.isArray(value.props)
	);
}

/** Mount once for an opted-in page tree. Keep ordinary links for progressive enhancement. */
export function createPageNavigation(
	browser: PageBrowser,
	version: string,
	pages: Readonly<Record<string, (props: Record<string, unknown>) => undefined>>,
) {
	validateVersion(version);
	const renderers = new Map(Object.entries(pages));

	let active: AbortController | undefined;

	let disposed = false;

	async function visit(href: string, push = true): Promise<void> {
		const current = new URL(browser.location.href);

		const target = new URL(href, current);

		if (
			disposed ||
			target.origin !== current.origin ||
			!['http:', 'https:'].includes(target.protocol) ||
			target.username ||
			target.password
		) {
			throw new TypeError('Page navigation requires a live same-origin HTTP URL.');
		}

		active?.abort();
		const request = new AbortController();

		active = request;
		try {
			const response = await browser.fetch(target.href, {
				headers: { [pageHeader]: '1', [versionHeader]: version },
				mode: 'same-origin',
				credentials: 'same-origin',
				cache: 'no-store',
				redirect: 'error',
				signal: request.signal,
			});

			if (
				response.status !== 200 ||
				response.redirected ||
				response.headers.get(pageHeader) !== '1' ||
				response.headers.get('Content-Type')?.split(';')[0] !== 'application/json'
			) {
				throw new Error('Expected a page response.');
			}

			const page: unknown = await response.json();

			if (!validPage(page, version)) {
				throw new Error('Invalid page response.');
			}

			const render = renderers.get(page.name);

			if (!render) {
				throw new Error('Unknown page.');
			}

			if (request.signal.aborted) {
				return;
			}

			render(page.props);

			// Rendering can synchronously unmount this navigator or start another visit.
			if (push && !request.signal.aborted) {
				browser.history.pushState(null, '', target.href);
			}
		} catch {
			if (!request.signal.aborted) {
				browser.location.assign(target.href);
			}
		} finally {
			if (active === request) {
				active = undefined;
			}
		}
	}

	function backOrForward() {
		void visit(browser.location.href, false);
	}

	browser.addEventListener('popstate', backOrForward);

	return {
		visit: (href: string) => visit(href),
		dispose() {
			disposed = true;
			active?.abort();
			browser.removeEventListener('popstate', backOrForward);
		},
	};
}
