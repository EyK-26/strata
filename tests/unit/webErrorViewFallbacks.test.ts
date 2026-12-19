import { describe, expect, test } from 'bun:test';

import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { Logger, runWithLogger } from '@getstrata/core/logging/logger';
import {
	createWebErrorView,
	errorTemplateName,
	renderKernelErrorChrome,
} from '@getstrata/core/view/webErrorView';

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

	test('a broken error page is logged and falls back to self-contained nonce styles', async () => {
		const logged: string[] = [];

		const logger = new Logger('fixture', {
			sink: {
				write(line) {
					logged.push(line);
				},
			},
		});

		const view = createWebErrorView({
			render: () => {
				throw new Error('render failed');
			},
		});

		const request = new Request('http://example.test/missing');

		const html = await runWithLogger(logger, () =>
			runWithRequestMeta(
				{ request, ipAddress: null, userAgent: null, cspNonce: 'owned-nonce' },
				() => view({ status: 404, title: 'Not Found', message: 'Missing', request }),
			),
		);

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
