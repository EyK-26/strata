import { expect, test } from 'bun:test';

import { PayloadTooLargeError, ValidationError } from '@getstrata/core/errors/http';
import { fileRule, imageRule } from '@getstrata/core/validation/uploads';

test('async upload rules enforce parser bounds and a narrower type list for one part', async () => {
	expect(() => fileRule({ types: ['text/html'] })).toThrow();
	expect(() => fileRule({ types: [] })).toThrow();
	expect(() => fileRule({ types: ['text/plain'], maxBytes: 0 })).toThrow();
	const text = new File(['hello'], '../report.txt', { type: 'text/plain' });

	const rule = fileRule({ types: ['text/plain'], maxBytes: 5 });

	expect(await rule(text)).toMatchObject({ fileName: 'report.txt', size: 5 });
	await expect(fileRule({ types: ['text/plain'], maxBytes: 4 })(text)).rejects.toBeInstanceOf(
		PayloadTooLargeError,
	);
	const form = new FormData();

	form.append('report', text);
	expect(
		await rule(new Request('https://app.test/', { method: 'POST', body: form }), 'report'),
	).toMatchObject({ size: 5 });
	await expect(imageRule()(text)).rejects.toBeInstanceOf(ValidationError);
});

test('image admission checks bytes and dimensions and returns only decoded and re-encoded content', async () => {
	const source = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
		'base64',
	);

	const bytes = await new Bun.Image(source).resize(10, 20).png().bytes();

	const file = new File([bytes], 'a.png', { type: 'image/png' });

	expect(() => imageRule({ maxHeight: 0 })).toThrow();
	expect(await imageRule({ maxWidth: 10, maxHeight: 20 })(file)).toMatchObject({
		width: 10,
		height: 20,
		contentType: 'image/png',
	});
	await expect(imageRule({ maxHeight: 19 })(file, 'avatar')).rejects.toMatchObject({
		details: { avatar: ['Image dimensions exceed the limit.'] },
	});
	await expect(
		imageRule()(new File([bytes.slice(0, 16)], 'broken.png', { type: 'image/png' })),
	).rejects.toBeInstanceOf(ValidationError);
});

test('byte limits leave room for multipart framing and also bound normalized output', async () => {
	expect(() => fileRule({ types: ['text/plain'], maxBytes: Number.MAX_SAFE_INTEGER })).toThrow();
	const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

	const file = new File([gif], 'pixel.gif', { type: 'image/gif' });

	expect((await imageRule()(file)).body.byteLength).toBeGreaterThan(gif.length);
	await expect(imageRule({ maxBytes: gif.length })(file)).rejects.toMatchObject({
		details: { image: ['Encoded image exceeds the byte limit.'] },
	});
});
