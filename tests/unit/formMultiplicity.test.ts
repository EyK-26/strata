import { expect, test } from 'bun:test';

import { ForbiddenError, ValidationError } from '#core/errors/http';
import { formDataToRecord, formDataToRepeatedRecord } from '#core/http/parseFormBody';
import { WebFormRequest } from '#core/http/webFormRequest';
import { rule } from '#core/validation/rules';

test('default conversion retains last text value and ignores files', () => {
	const form = new FormData();

	form.append('email', 'first@example.test');
	form.append('email', new File(['file'], 'email.txt'));
	form.append('email', 'second@example.test');
	expect(formDataToRecord(form)).toEqual({ email: 'second@example.test' });
});

test('opt-in conversion preserves all values in field order, including mixed files', async () => {
	const form = new FormData(),
		file = new File(['Žluťoučký'], 'note.txt', { type: 'text/plain' });

	form.append('email', 'first@example.test');
	form.append('email', file);
	form.append('email', 'second@example.test');
	form.append('single', 'one');
	const values = formDataToRepeatedRecord(form);

	expect(values.email).toEqual(['first@example.test', file, 'second@example.test']);
	expect(values.single).toEqual(['one']);
	expect(values.email?.[1]).toBeInstanceOf(File);
	const entry = values.email?.[1];

	if (!(entry instanceof File)) {
		throw new Error('Expected preserved file');
	}

	expect(await entry.text()).toBe('Žluťoučký');
});

test('preserved conversion handles prototype names as ordinary own data keys', () => {
	const form = new FormData();

	for (const key of ['__proto__', 'constructor', 'toString', '']) {
		form.append(key, 'one');
	}

	const values = formDataToRepeatedRecord(form);

	expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
	for (const key of ['__proto__', 'constructor', 'toString', '']) {
		expect(Object.hasOwn(values, key)).toBe(true);
		expect(values[key]).toEqual(['one']);
	}
});

test('a custom parser is given the last text of each field, and rules see every value', async () => {
	class Echo extends WebFormRequest<unknown> {
		protected parse(payload: unknown) {
			return payload;
		}
	}

	const request = () =>
		new Request('http://example.test/form', {
			method: 'POST',
			body: 'email=a%40example.test&email=b%40example.test',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
		});

	expect(await new Echo().validate(request())).toEqual({ email: 'b@example.test' });

	const Single = WebFormRequest.rules({ email: [rule.string()] });

	await expect(new Single().validate(request())).rejects.toThrow(ValidationError);
});

test('authorization refuses a form before it is read', async () => {
	class Denied extends WebFormRequest<unknown> {
		override authorize() {
			return false;
		}

		protected parse(payload: unknown) {
			return payload;
		}
	}

	const request = new Request('http://example.test/form', {
		method: 'POST',
		body: new URLSearchParams({ email: 'one@example.test' }),
	});

	await expect(new Denied().validate(request)).rejects.toThrow(ForbiddenError);
	expect(request.bodyUsed).toBe(false);
});

test('empty preserved forms and generic entries remain lossless', () => {
	expect(formDataToRepeatedRecord(new FormData())).toEqual({});
	expect(formDataToRepeatedRecord(new Map([['count', 2]]))).toEqual({
		count: [2],
	});
	expect(formDataToRecord(new Map([['count', 2]]))).toEqual({});
});
