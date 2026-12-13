import { expect, test } from 'bun:test';

import { validateUploadFile } from '@getstrata/core/http/parseMultipartUpload';
import { isAllowedMimeType } from '@getstrata/core/http/uploads';
import { renderMarkdownMail } from '@getstrata/core/mail/markdownMail';
import { sanitizeMailHtml } from '@getstrata/core/mail/sanitizeMailHtml';
import { isImageMimeType, normalizeMimeType } from '@getstrata/core/media/imageTransform';
import { renderKernelErrorChrome } from '@getstrata/core/view';

test('MIME consumers agree on normalization while preserving explicit missing-type upload policy', async () => {
	for (const type of ['IMAGE/PNG', ' image/png ; charset=binary', 'image/png']) {
		expect(normalizeMimeType(type)).toBe('image/png');
		expect(isImageMimeType(type)).toBe(true);
		expect(isAllowedMimeType(type)).toBe(true);
	}

	expect(normalizeMimeType(' ; charset=utf-8')).toBe('');
	expect(isImageMimeType('')).toBe(false);
	expect(isAllowedMimeType('')).toBe(false);
	expect(isAllowedMimeType('', true)).toBe(true);
	const missing = new File(['synthetic contents'], 'unknown.bin');

	await expect(validateUploadFile(missing)).rejects.toThrow();
	const accepted = await validateUploadFile(missing, 'file', {
		maxBytes: 100,
		allowUnknownMime: true,
	});

	expect(accepted.mimeType).toBe('application/octet-stream');
	expect(new TextDecoder().decode(accepted.contents)).toBe('synthetic contents');
	const text = await validateUploadFile(
		new File(['hello'], 'plain.txt', {
			type: 'text/plain; charset=utf-8',
		}),
	);

	expect(text.mimeType).toBe('text/plain');
});

test('native escaping protects mail fields and error chrome, and sanitized links stay stable', () => {
	const mail = renderMarkdownMail('Message', {
		title: `O'Reilly <script>alert("x")</script>`,
		preview: `A "quoted" preview & more`,
	});

	expect(mail.html).toContain('O&#x27;Reilly');
	expect(mail.html).not.toContain('<script>');
	expect(mail.html).toContain('&quot;quoted&quot;');
	const link = sanitizeMailHtml(`<a href="https://example.test/?q=O'Reilly">open</a>`);

	expect(link).toContain('O&#x27;Reilly');
	expect(sanitizeMailHtml(link)).toBe(link);
	const chrome = renderKernelErrorChrome({
		status: 422,
		title: `Can't continue`,
		message: `<script>alert('unsafe')</script>`,
		errors: { field: [`A user's value <b>must stay text</b>`] },
	});

	expect(chrome).toContain('Can&#x27;t continue');
	expect(chrome).not.toContain('<script>');
	expect(chrome).not.toContain('<b>must stay text</b>');
	expect(chrome).toContain('&lt;b&gt;must stay text&lt;/b&gt;');
});
