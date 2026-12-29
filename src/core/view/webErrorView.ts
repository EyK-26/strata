import { pullFlash, withFlashClear } from '../http/flashSession';
import { currentRequestMeta } from '../http/requestMetaContext';
import { sanitizeInternalPath } from '../http/safeInternalPath';
import { language, visitorText } from '../language/language';
import { appLogger } from '../logging/logger';

import { htmlResponse } from './htmlResponse';

interface WebErrorViewInput {
	status: number;
	title: string;
	message: string;
	request?: Request;
	errors?: Record<string, string[]>;
}

interface WebErrorViewOptions {
	render?: (input: WebErrorViewInput) => Promise<string> | string;
}

type WebErrorView = (input: WebErrorViewInput) => Promise<string>;

/** Captures a renderer for one application, including its safe kernel fallback. */
function createWebErrorView(options: WebErrorViewOptions = {}): WebErrorView {
	const render = options.render;

	return async (input) => {
		const resolved = { ...input, request: input.request ?? currentRequestMeta().request };

		if (render) {
			try {
				return await render(resolved);
			} catch (error) {
				try {
					appLogger.warn('Error page rendering failed', { status: input.status, error });
				} catch {
					// The fallback must also work if the application's logger fails.
				}
			}
		}

		return renderKernelErrorChrome(resolved);
	};
}

/** Native navigation works with strict CSP and without JavaScript. Never trust external referrers. */
function errorReturnPath(request: Request | undefined): string {
	if (!request) {
		return '/';
	}

	try {
		const current = new URL(request.url);

		const previous = new URL(request.headers.get('referer') ?? '');

		if (
			!(
				currentRequestMeta().forms?.acceptsOrigin(request, previous.origin) ??
				previous.origin === current.origin
			) ||
			((request.method === 'GET' || request.method === 'HEAD') &&
				previous.pathname === current.pathname)
		) {
			return '/';
		}

		// Do not reflect credentials, capability query values or fragments into error pages.
		return sanitizeInternalPath(previous.pathname, '/');
	} catch {
		return '/';
	}
}

function renderKernelErrorChrome(input: WebErrorViewInput): string {
	const title = Bun.escapeHTML(input.title);

	const message = Bun.escapeHTML(input.message);

	const meta = currentRequestMeta();

	const nonce = input.request === meta.request ? meta.resolveCspNonce?.() : undefined;

	const styles = nonce
		? `<style nonce="${Bun.escapeHTML(nonce)}">body{font:1rem/1.5 system-ui,sans-serif;margin:2rem auto;max-width:48rem;padding:0 1rem}a{color:inherit}</style>`
		: '';

	const errorLines = Object.entries(input.errors ?? {})
		.flatMap(([field, messages]) => {
			const name = visitorText(field);

			return messages.map((item) => `${name}: ${item}`);
		})
		.map((line) => `<li>${Bun.escapeHTML(line)}</li>`)
		.join('');

	const details = errorLines ? `<ul class="error-list">${errorLines}</ul>` : '';

	const goBack =
		input.status === 422
			? `<p><a href="${Bun.escapeHTML(errorReturnPath(input.request ?? currentRequestMeta().request))}">${Bun.escapeHTML(visitorText('Go back'))}</a></p>`
			: '';

	return `<!doctype html>
<html lang="${Bun.escapeHTML(language())}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    ${styles}
  </head>
  <body>
    <header class="site-header">
      <a class="brand" href="/">${Bun.escapeHTML(visitorText('Home'))}</a>
    </header>
    <main class="site-main">
      <section class="page-header">
        <h1>${title}</h1>
        ${message === title ? '' : `<p>${message}</p>`}
        ${details}
        ${goBack}
      </section>
    </main>
  </body>
</html>
`;
}

function errorTemplateName(status: number): string {
	if (status === 404) {
		return 'errors/not-found';
	}

	if (status === 403) {
		return 'errors/forbidden';
	}

	return 'errors/error';
}

async function htmlErrorResponse(
	input: WebErrorViewInput & { status: number },
	render: WebErrorView = currentRequestMeta().webErrorView ?? createWebErrorView(),
): Promise<Response> {
	const shown = {
		...input,
		title: visitorText(input.title),
		message: visitorText(input.message),
	};

	const response = htmlResponse(await render(shown), { status: input.status });

	response.headers.set('Cache-Control', 'no-store');

	const { forms, request: served, webErrorView } = currentRequestMeta();

	const request = input.request ?? served;

	// The application's own error page has a layout, which shows the waiting message too.
	return render === webErrorView && forms && request && pullFlash(request, forms.flash)
		? withFlashClear(response, forms.flash)
		: response;
}

async function notFoundHtmlResponse(): Promise<Response> {
	return htmlErrorResponse({
		status: 404,
		title: 'Not Found',
		message: 'The page you requested was not found.',
	});
}

export type { WebErrorView, WebErrorViewInput, WebErrorViewOptions };
export {
	createWebErrorView,
	errorTemplateName,
	htmlErrorResponse,
	notFoundHtmlResponse,
	renderKernelErrorChrome,
};
