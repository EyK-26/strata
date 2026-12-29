import { describe, expect, test } from 'bun:test';

import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { Logger, runWithLogger } from '#core/logging/logger';
import {
	createWebErrorView,
	errorTemplateName,
	htmlErrorResponse,
	renderKernelErrorChrome,
} from '#core/view/webErrorView';

describe('web error view fallbacks', () => {
	test('maps status codes to their application error templates', () => {
		expect(errorTemplateName(404)).toBe('errors/not-found');
		expect(errorTemplateName(403)).toBe('errors/forbidden');
		expect(errorTemplateName(500)).toBe('errors/error');
	});

	test('validation chrome outside a request links back to the home page', () => {
		const html = renderKernelErrorChrome({
			status: 422,
			title: 'Invalid input',
			message: 'Please fix the errors below.',
			errors: { name: ['is required'] },
		});

		expect(html).toContain('<p><a href="/">Go back</a></p>');
		expect(html).toContain('<li>name: is required</li>');
	});

	test('generates the kernel page even when both the renderer and logger fail', async () => {
		const renderFailure = new Error('private renderer failure');

		const warnings: unknown[] = [];

		const logger = {
			debug() {},
			info() {},
			error() {},
			warn(message: string, context: unknown) {
				warnings.push({ message, context });
				throw new Error('private logger failure');
			},
		};

		const render = createWebErrorView(async () => {
			throw renderFailure;
		});

		const page = await runWithLogger(logger, () =>
			htmlErrorResponse(
				{ status: 500, title: 'Unable to continue', message: 'Please try again.' },
				render,
			),
		);

		const html = await page.text();

		expect(html).toContain('<title>Unable to continue</title>');
		expect(html).toContain('<p>Please try again.</p>');
		expect(html).not.toContain('private');
		expect(warnings).toEqual([
			{ message: 'Error page rendering failed', context: { status: 500, error: renderFailure } },
		]);
	});

	test('a broken error page is logged and falls back to self-contained nonce styles', async () => {
		const logged: string[] = [];

		const logger = new Logger('fixture', {
			sink: {
				write(line) {
					logged.push(line);
				},
			},
		});

		const view = createWebErrorView(() => {
			throw new Error('render failed');
		});

		const request = new Request('http://example.test/missing');

		const page = await runWithLogger(logger, () =>
			runWithRequestMeta(
				{ request, ipAddress: null, userAgent: null, resolveCspNonce: () => 'owned-nonce' },
				() =>
					htmlErrorResponse({ status: 404, title: 'Not Found', message: 'Missing', request }, view),
			),
		);

		const html = await page.text();

		expect(html).toContain('<style nonce="owned-nonce">');
		expect(html).not.toContain('render failed');
		expect(logged).toHaveLength(1);
		expect(JSON.parse(logged[0] ?? '{}')).toMatchObject({
			level: 'warn',
			status: 404,
			message: 'Error page rendering failed',
		});
	});
});
