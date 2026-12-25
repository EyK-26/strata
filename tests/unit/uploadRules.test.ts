import { expect, test } from 'bun:test';

import { PayloadTooLargeError, ValidationError } from '@getstrata/core/errors/http';
import { WebFormRequest } from '@getstrata/core/http/webFormRequest';
import { rule } from '@getstrata/core/validation/rules';
import { fileReader, imageReader } from '@getstrata/core/validation/uploads';

test('async upload rules enforce parser bounds and a narrower type list for one part', async () => {
	expect(() => fileReader({ types: ['text/html'] })).toThrow();
	expect(() => fileReader({ types: [] })).toThrow();
	expect(() => fileReader({ types: ['text/plain'], maxBytes: 0 })).toThrow();
	const text = new File(['hello'], '../report.txt', { type: 'text/plain' });

	const rule = fileReader({ types: ['text/plain'], maxBytes: 5 });

	expect(await rule(text)).toMatchObject({ fileName: 'report.txt', size: 5 });
	await expect(fileReader({ types: ['text/plain'], maxBytes: 4 })(text)).rejects.toBeInstanceOf(
		PayloadTooLargeError,
	);
	const form = new FormData();

	form.append('report', text);
	expect(
		await rule(new Request('https://app.test/', { method: 'POST', body: form }), 'report'),
	).toMatchObject({ size: 5 });
	await expect(imageReader()(text)).rejects.toBeInstanceOf(ValidationError);
});

test('image admission checks bytes and dimensions and returns only decoded and re-encoded content', async () => {
	const source = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
		'base64',
	);

	const bytes = await new Bun.Image(source).resize(10, 20).png().bytes();

	const file = new File([bytes], 'a.png', { type: 'image/png' });

	expect(() => imageReader({ maxHeight: 0 })).toThrow();
	expect(await imageReader({ maxWidth: 10, maxHeight: 20 })(file)).toMatchObject({
		width: 10,
		height: 20,
		contentType: 'image/png',
	});
	await expect(imageReader({ maxHeight: 19 })(file, 'avatar')).rejects.toMatchObject({
		details: { avatar: ['Image dimensions exceed the limit.'] },
	});
	await expect(
		imageReader()(new File([bytes.slice(0, 16)], 'broken.png', { type: 'image/png' })),
	).rejects.toBeInstanceOf(ValidationError);
});

test('byte limits leave room for multipart framing and also bound normalized output', async () => {
	expect(() => fileReader({ types: ['text/plain'], maxBytes: Number.MAX_SAFE_INTEGER })).toThrow();
	const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

	const file = new File([gif], 'pixel.gif', { type: 'image/gif' });

	expect((await imageReader()(file)).body.byteLength).toBeGreaterThan(gif.length);
	await expect(imageReader({ maxBytes: gif.length })(file)).rejects.toMatchObject({
		details: { image: ['Encoded image exceeds the byte limit.'] },
	});
});

class Attach extends WebFormRequest.rules({
	cover: [rule.file({ types: ['text/plain'], maxBytes: 8 })],
	scan: {
		label: 'Signed scan',
		rules: [rule.required(), rule.file({ types: ['application/pdf'] })],
	},
}) {}

const attach = (fields: Record<string, File | string>) => {
	const body = new FormData();

	for (const [name, value] of Object.entries(fields)) {
		body.set(name, value);
	}

	return new Attach().validate(new Request('http://app.test/', { method: 'POST', body }));
};

const pdf = new File(['%PDF-1.7 x'], 'a.pdf', { type: 'application/pdf' });

test('a request class holds the file it accepted', async () => {
	const input = await attach({
		cover: new File(['hello'], 'a.txt', { type: 'text/plain' }),
		scan: pdf,
	});

	expect(await input.cover?.text()).toBe('hello');
	expect(input.scan.name).toBe('a.pdf');
	expect(Attach.schema).toMatchObject({
		properties: { cover: { type: 'string', format: 'binary' } },
	});
});

test('an input nothing was chosen for sends no file', async () => {
	const empty = new File([], '', { type: 'application/octet-stream' });

	expect((await attach({ cover: empty, scan: pdf })).cover).toBeUndefined();
	await expect(attach({ scan: empty })).rejects.toMatchObject({
		details: { scan: ['"Signed scan" is required.'] },
	});
});

test.each([
	[new File(['123456789'], 'a.txt', { type: 'text/plain' }), '"cover" must be at most 8 bytes.'],
	[
		new File(['x'], 'a.html', { type: 'text/html' }),
		'"cover" has a file type that is not accepted.',
	],
	[new File([], 'a.txt', { type: 'text/plain' }), '"cover" must be a file that is not empty.'],
	['a.txt', '"cover" must be a file that is not empty.'],
])('a request class refuses %p before reading it', async (cover, message) => {
	await expect(attach({ cover, scan: pdf })).rejects.toMatchObject({
		details: { cover: [message] },
	});
});

test('a request class refuses a file whose content is not what it claims', async () => {
	const forged = new File(['<html>'], 'a.pdf', { type: 'application/pdf' });

	await expect(attach({ scan: forged })).rejects.toMatchObject({
		status: 422,
		details: { scan: [expect.any(String)] },
	});
});

test('a failure to read the file is not reported as a refused field', async () => {
	class Unreadable extends File {
		override arrayBuffer(): Promise<ArrayBuffer> {
			return Promise.reject(new TypeError('gone'));
		}
	}

	const file = new Unreadable(['x'], 'a.txt', { type: 'text/plain' });

	await expect(rule.file({ types: ['text/plain'] }).verify(file, 'cover')).rejects.toThrow('gone');
});
