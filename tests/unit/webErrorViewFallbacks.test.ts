import { describe, expect, test } from 'bun:test';

import { errorTemplateName, renderKernelErrorChrome } from '@getstrata/core/view/webErrorView';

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
});
