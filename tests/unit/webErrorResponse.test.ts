import { afterEach, describe, expect, test } from 'bun:test';

import {
	BadRequestError,
	ForbiddenError,
	HttpError,
	UnauthorizedError,
	ValidationError,
} from '#core/errors/http';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import {
	normalizeFieldErrors,
	webErrorResponse as renderWebErrorResponse,
} from '#core/http/webErrorResponse';

let viewsEnabled = false;

function webErrorResponse(error: unknown, request?: Request) {
	return renderWebErrorResponse(error, request, { enabled: viewsEnabled, production: false });
}

describe('normalizeFieldErrors', () => {
	test('returns an empty object for invalid details', () => {
		expect(normalizeFieldErrors(null)).toEqual({});
		expect(normalizeFieldErrors(undefined)).toEqual({});
		expect(normalizeFieldErrors('invalid')).toEqual({});
		expect(normalizeFieldErrors([])).toEqual({});
	});

	test('normalizes array and string messages', () => {
		expect(
			normalizeFieldErrors({
				name: ['is required', 42],
				slug: 'already taken',
				ignored: 123,
			}),
		).toEqual({
			name: ['is required', '42'],
			slug: ['already taken'],
		});
	});
});

describe('webErrorResponse', () => {
	afterEach(() => {
		viewsEnabled = false;
	});

	test('returns null when request is missing', async () => {
		expect(await webErrorResponse(new BadRequestError('Bad Request'))).toBeNull();
	});

	test('returns null when views are disabled', async () => {
		viewsEnabled = false;

		const request = new Request('http://example.test/widgets', {
			headers: { accept: 'text/html' },
		});

		expect(await webErrorResponse(new BadRequestError('Bad Request'), request)).toBeNull();
	});

	test('returns null when the client prefers JSON', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/api/v1/widgets', {
			headers: { accept: 'application/json' },
		});

		expect(await webErrorResponse(new BadRequestError('Bad Request'), request)).toBeNull();
	});

	test('returns null for /api/ even when Accept is HTML', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/api/apply/me', {
			headers: { accept: 'text/html' },
		});

		expect(await webErrorResponse(new ForbiddenError('staff cookie'), request)).toBeNull();
	});

	test('redirects unauthorized errors to login', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/widgets/new?tab=info', {
			headers: { accept: 'text/html' },
		});

		const response = await webErrorResponse(new UnauthorizedError(), request);

		expect(response?.status).toBe(302);
		expect(response?.headers.get('location')).toBe('/login?redirect=%2Fwidgets%2Fnew%3Ftab%3Dinfo');
	});

	test('renders validation errors with field summaries', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			headers: { accept: 'text/html' },
		});

		const error = new ValidationError('Validation failed', {
			name: ['is required'],
			slug: 'already taken',
		});

		const response = await webErrorResponse(error, request);

		const html = await response?.text();

		expect(response?.status).toBe(422);
		expect(html).toContain('<!doctype html>');
		expect(html).not.toContain('href="/assets/app.css"');
		expect(html).toContain('Validation failed');
		expect(html).toContain('name: is required');
		expect(html).toContain('slug: already taken');
		expect(html).toContain('Go back');
	});

	test('falls back to the validation message when field details are empty', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/widgets', {
			headers: { accept: 'text/html' },
		});

		const error = new ValidationError('Validation failed', null);

		const response = await webErrorResponse(error, request);

		const html = await response?.text();

		expect(html).toContain('Validation failed');
	});

	test('renders generic HTTP errors as HTML', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/widgets', {
			headers: { accept: 'text/html' },
		});

		const response = await webErrorResponse(new BadRequestError('Invalid widget'), request);

		const html = await response?.text();

		expect(response?.status).toBe(400);
		expect(html).toContain('<!doctype html>');
		expect(html).not.toContain('href="/assets/app.css"');
		expect(html).toContain('Invalid widget');
	});

	test('renders a foreign Forbidden-shaped error as HTTP 403', async () => {
		viewsEnabled = true;

		class ForeignForbidden extends Error {
			readonly status = 403;

			constructor() {
				super('Forbidden');
				this.name = 'ForbiddenError';
			}
		}

		const request = new Request('http://example.test/users', {
			headers: { accept: 'text/html' },
		});

		const foreign = new ForeignForbidden();

		expect(foreign instanceof HttpError).toBe(false);

		const response = await webErrorResponse(foreign, request);

		const html = await response?.text();

		expect(response?.status).toBe(403);
		expect(html).toContain('Forbidden');
	});

	test('renders ForbiddenError as HTTP 403', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/users', {
			headers: { accept: 'text/html' },
		});

		const response = await webErrorResponse(new ForbiddenError(), request);

		const html = await response?.text();

		expect(response?.status).toBe(403);
		expect(html).toContain('Forbidden');
	});

	test('maps non-http errors through mapDatabaseError', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/widgets', {
			headers: { accept: 'text/html' },
		});

		const response = await webErrorResponse(new Error('connection refused'), request);

		const html = await response?.text();

		expect(response?.status).toBe(500);
		expect(html).not.toContain('connection refused');
		expect(html).toContain('Internal server error.');
	});

	test('passes through existing HttpError instances', async () => {
		viewsEnabled = true;

		const request = new Request('http://example.test/widgets', {
			headers: { accept: 'text/html' },
		});

		const error = new HttpError(418, 'I am a teapot');

		const response = await webErrorResponse(error, request);

		const html = await response?.text();

		expect(response?.status).toBe(418);
		expect(html).toContain('I am a teapot');
	});
});

describe('CSP-safe validation return links', () => {
	test.each([
		['http://example.test/admin/products?token=private#fragment', '/admin/products'],
		['https://attacker.test/steal', '/'],
		['javascript:alert(1)', '/'],
		['http://example.test/widgets', '/'],
		['http://example.test/%2f%2fattacker.test', '/'],
		['invalid referrer', '/'],
		['', '/'],
	])('referrer %s produces safe native navigation', async (referer, expected) => {
		const { renderKernelErrorChrome } = await import('#core/view/webErrorView');

		const html = renderKernelErrorChrome({
			status: 422,
			title: 'Invalid operation',
			message: 'Cannot delete',
			request: new Request('http://example.test/widgets', { headers: { referer } }),
		});

		expect(html).toContain(`href="${expected}">Go back`);
		expect(html).not.toContain('javascript:');
		expect(html).not.toContain('private');
	});
});

test('a failed POST may return to the same safe GET form/list path', async () => {
	const { renderKernelErrorChrome } = await import('#core/view/webErrorView');

	const html = renderKernelErrorChrome({
		status: 422,
		title: 'Invalid operation',
		message: 'Cannot delete',
		request: new Request('http://example.test/widgets', {
			method: 'POST',
			headers: { referer: 'http://example.test/widgets' },
		}),
	});

	expect(html).toContain('href="/widgets">Go back');
});

test('supplied invalid credentials remain HTTP 401 while anonymous protected requests redirect', async () => {
	viewsEnabled = true;
	const { InvalidCredentialsError } = await import('#core/errors/http');

	const { withErrorHandling } = await import('#core/http/response');

	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch: withErrorHandling(
			(request: Request) => {
				if (request.headers.has('authorization')) {
					throw new InvalidCredentialsError();
				}

				throw new UnauthorizedError();
			},
			{ enabled: true, production: false },
		),
	});

	try {
		const origin = `http://127.0.0.1:${server.port}`;

		const invalid = await fetch(`${origin}/login`, {
			headers: { accept: 'text/html', authorization: 'Bearer invalid' },
			redirect: 'manual',
		});

		expect(invalid.status).toBe(401);
		expect(invalid.headers.get('location')).toBeNull();
		const followed = await fetch(`${origin}/login`, {
			headers: { accept: 'text/html', authorization: 'Bearer invalid' },
		});

		expect(followed.status).toBe(401);
		const anonymous = await fetch(`${origin}/private`, {
			headers: { accept: 'text/html' },
			redirect: 'manual',
		});

		expect(anonymous.status).toBe(302);
		expect(anonymous.headers.get('location')).toContain('/login?redirect=');
	} finally {
		await server.stop(true);
		viewsEnabled = false;
	}
});

test('captured error policies isolate production redaction and ignore later ambient mode', async () => {
	const { withErrorHandling } = await import('#core/http/response');

	const { spyOn } = await import('bun:test');

	const log = spyOn(console, 'error').mockImplementation(() => undefined);

	const production = { enabled: true, production: true };

	const productionHandler = withErrorHandling((_request: Request) => {
		throw new HttpError(500, 'private diagnostics');
	}, production);

	const developmentHandler = withErrorHandling(
		(_request: Request) => {
			throw new HttpError(500, 'development diagnostics');
		},
		{ enabled: true, production: false },
	);

	const unownedHandler = withErrorHandling((_request: Request) => {
		throw new BadRequestError('ownerless');
	});

	production.production = false;
	production.enabled = false;
	try {
		const request = new Request('https://app.test/error', { headers: { accept: 'text/html' } });

		const [safe, debug, unowned] = await Promise.all([
			productionHandler(request),
			developmentHandler(request),
			unownedHandler(request),
		]);

		expect(await safe.text()).toContain('Something went wrong.');
		expect(await debug.text()).toContain('development diagnostics');
		expect(unowned.headers.get('content-type')).toContain('application/json');
		expect(await unowned.json()).toEqual({ code: 'bad_request', error: 'ownerless' });
	} finally {
		log.mockRestore();
	}
});

test('the error page returns to a page the forms of this application accept', async () => {
	const { renderKernelErrorChrome } = await import('#core/view/webErrorView');

	const html = runWithRequestMeta(
		{
			ipAddress: null,
			userAgent: null,
			forms: {
				flash: { secret: 'a-secret-of-sufficient-length', cookieName: 'flash', production: true },
				acceptsOrigin: (_request, origin) => origin === 'https://example.test',
			},
		},
		() =>
			renderKernelErrorChrome({
				status: 422,
				title: 'Invalid operation',
				message: 'Cannot delete',
				// Behind TLS offload the page is https and the request is not.
				request: new Request('http://example.test/widgets/1', {
					headers: { referer: 'https://example.test/widgets' },
				}),
			}),
	);

	expect(html).toContain('href="/widgets">Go back');
});
