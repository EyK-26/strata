import { describe, expect, test } from 'bun:test';

import { BadRequestError, ForbiddenError, ValidationError } from '@getstrata/core/errors/http';
import { WebFormRequest } from '@getstrata/core/http/webFormRequest';
import {
	arrayRule,
	booleanRule,
	emailRule,
	enumRule,
	integerRule,
	jsonRule,
	nullable,
	optional,
	pattern,
	present,
	required,
	sometimes,
	stringRule,
} from '@getstrata/core/validation/rules';

class CreateWidgetRequest extends WebFormRequest<{ name: string }> {
	constructor(private readonly allowed: boolean = true) {
		super();
	}

	override authorize(): boolean {
		return this.allowed;
	}

	protected parse(payload: unknown): { name: string } {
		if (
			payload === null ||
			typeof payload !== 'object' ||
			Array.isArray(payload) ||
			typeof (payload as { name?: unknown }).name !== 'string' ||
			(payload as { name: string }).name.trim() === ''
		) {
			throw new BadRequestError('"name" is required and must be a string.');
		}

		return { name: (payload as { name: string }).name.trim() };
	}
}

class ValidatedWidgetRequest extends WebFormRequest<{ name: string }> {
	protected parse(): { name: string } {
		throw new ValidationError('Validation failed', { name: ['is required'] });
	}
}

class BrokenWidgetRequest extends WebFormRequest<{ name: string }> {
	protected parse(): { name: string } {
		throw new Error('unexpected parser failure');
	}
}

class DefaultAuthorizedWidgetRequest extends WebFormRequest<{ name: string }> {
	protected parse(payload: unknown): { name: string } {
		return { name: String((payload as { name: string }).name) };
	}
}

describe('WebFormRequest', () => {
	test('validatePayload parses without authorize', () => {
		class GuestOnlyRequest extends WebFormRequest<{ name: string }> {
			override authorize(): boolean {
				return false;
			}

			protected parse(payload: unknown): { name: string } {
				return { name: String((payload as { name: string }).name) };
			}
		}

		expect(new GuestOnlyRequest().validatePayload({ name: 'Relay' })).toEqual({ name: 'Relay' });
	});

	test('allows requests by default when authorize is not overridden', async () => {
		const request = new Request('http://example.test/api/v1/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new DefaultAuthorizedWidgetRequest().validate(request)).resolves.toEqual({
			name: 'Relay',
		});
	});

	test('authorize defaults to true', () => {
		const instance = new DefaultAuthorizedWidgetRequest();

		const request = new Request('http://example.test/widgets');

		expect(instance.authorize(request)).toBe(true);
	});

	test('supports async authorize implementations', async () => {
		class AsyncWidgetRequest extends WebFormRequest<{ name: string }> {
			override authorize(): Promise<boolean> {
				return Promise.resolve(true);
			}

			protected parse(payload: unknown): { name: string } {
				return { name: String((payload as { name: string }).name) };
			}
		}

		const request = new Request('http://example.test/api/v1/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new AsyncWidgetRequest().validate(request)).resolves.toEqual({
			name: 'Relay',
		});
	});

	test('validates JSON bodies after authorize succeeds', async () => {
		const request = new Request('http://example.test/api/v1/widgets', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new CreateWidgetRequest().validate(request)).resolves.toEqual({
			name: 'Relay',
		});
	});

	test('validates form bodies for HTML requests', async () => {
		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				accept: 'text/html',
			},
			body: 'name=Relay',
		});

		await expect(new CreateWidgetRequest().validate(request)).resolves.toEqual({
			name: 'Relay',
		});
	});

	test('rejects unauthorized requests before parsing the body', async () => {
		const request = new Request('http://example.test/api/v1/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new CreateWidgetRequest(false).validate(request)).rejects.toThrow(ForbiddenError);
	});

	test('rethrows ValidationError from parse', async () => {
		const request = new Request('http://example.test/api/v1/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new ValidatedWidgetRequest().validate(request)).rejects.toThrow(ValidationError);
	});

	test('rethrows non-validation errors from parse', async () => {
		const request = new Request('http://example.test/api/v1/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new BrokenWidgetRequest().validate(request)).rejects.toThrow(
			'unexpected parser failure',
		);
	});
});

describe('schema-based web form requests', () => {
	const ProjectRequest = WebFormRequest.rules({
		name: [required(), stringRule()],
		status: [required(), enumRule(['open', 'closed'])],
		seats: [optional(), integerRule()],
		billing: [optional(), emailRule()],
		priority: { label: 'Priority', rules: [sometimes(), enumRule(['low', 'high'])] },
		notes: [optional(), stringRule()],
		archived: [optional(), booleanRule()],
		tags: [optional(), arrayRule(stringRule())],
		members: [optional(), arrayRule(integerRule())],
	});

	const fields: [string, string][] = [
		['name', ' Website '],
		['status', 'open'],
	];

	const encodings = {
		urlencoded: (entries: [string, string][]) => new URLSearchParams(entries),
		multipart: (entries: [string, string][]) => {
			const form = new FormData();

			for (const [key, value] of entries) {
				form.append(key, value);
			}

			return form;
		},
	};

	function submit(body: URLSearchParams | FormData) {
		return new ProjectRequest().validate(
			new Request('http://example.test/projects', { method: 'POST', body }),
		);
	}

	for (const [encoding, encode] of Object.entries(encodings)) {
		test(`${encoding}: scalar and enum fields take their single value`, async () => {
			await expect(
				submit(encode([...fields, ['_token', 'x'], ['seats', '3'], ['archived', '1']])),
			).resolves.toEqual({ name: 'Website', status: 'open', seats: 3, archived: true });
		});

		test(`${encoding}: blank optional inputs are not filled in, blank text is kept`, async () => {
			await expect(
				submit(
					encode([...fields, ['seats', ''], ['billing', ''], ['priority', ''], ['notes', '']]),
				),
			).resolves.toEqual({ name: 'Website', status: 'open', archived: false, notes: '' });
		});

		test(`${encoding}: emptying a nullable number clears it`, async () => {
			const Task = WebFormRequest.rules({ hours: [nullable(), integerRule()] });

			await expect(
				new Task().validate(
					new Request('http://example.test/', {
						method: 'POST',
						body: encode([['hours', ' ']]),
					}),
				),
			).resolves.toEqual({ hours: null });
		});

		test(`${encoding}: a blank required input is reported as required`, async () => {
			await expect(
				submit(
					encode([
						['name', 'Website'],
						['status', ''],
					]),
				),
			).rejects.toMatchObject({ details: { status: ['"status" is required.'] } });
		});

		test(`${encoding}: array fields collect one value or several`, async () => {
			await expect(submit(encode([...fields, ['tags', 'a'], ['members', '7']]))).resolves.toEqual({
				name: 'Website',
				status: 'open',
				archived: false,
				tags: ['a'],
				members: [7],
			});
			await expect(
				submit(encode([...fields, ['members', '7'], ['members', '8']])),
			).resolves.toMatchObject({ members: [7, 8] });
		});

		test(`${encoding}: name[] fills the array field name`, async () => {
			await expect(
				submit(encode([...fields, ['tags[]', 'x'], ['tags[]', 'y']])),
			).resolves.toMatchObject({ tags: ['x', 'y'] });
		});

		test(`${encoding}: blank entries leave an array empty, which required() refuses`, async () => {
			await expect(
				submit(encode([...fields, ['tags', ''], ['members', ' ']])),
			).resolves.toMatchObject({ tags: [], members: [] });
			const Required = WebFormRequest.rules({ tags: [required(), arrayRule(stringRule())] });

			await expect(
				new Required().validate(
					new Request('http://example.test/', { method: 'POST', body: encode([['tags', '']]) }),
				),
			).rejects.toMatchObject({ details: { tags: ['"tags" is required.'] } });
		});

		test(`${encoding}: whitespace-only input counts as blank`, async () => {
			await expect(
				submit(encode([...fields, ['seats', '  '], ['billing', ' \t'], ['notes', '  ']])),
			).resolves.toEqual({ name: 'Website', status: 'open', archived: false, notes: '' });
		});

		test(`${encoding}: boolean fields follow checkbox rules, the last value winning`, async () => {
			const cases: [string[], boolean][] = [
				[[], false],
				[['on'], true],
				[['1'], true],
				[['true'], true],
				[['0'], false],
				[['false'], false],
				[['off'], false],
				[['0', 'on'], true],
				[['0', '1'], true],
				[['1', '0'], false],
			];

			for (const [values, expected] of cases) {
				await expect(
					submit(
						encode([...fields, ...values.map((value): [string, string] => ['archived', value])]),
					),
				).resolves.toMatchObject({ archived: expected });
			}

			await expect(submit(encode([...fields, ['archived', 'maybe']]))).rejects.toMatchObject({
				details: { archived: expect.any(Array) },
			});
		});

		test(`${encoding}: a repeated scalar field is rejected, even with equal values`, async () => {
			await expect(
				submit(encode([...fields, ['name', 'Website'], ['priority', 'low'], ['priority', 'high']])),
			).rejects.toMatchObject({
				details: {
					name: ['"name" must be submitted only once.'],
					priority: ['"Priority" must be submitted only once.'],
				},
			});
		});
	}

	test('JSON bodies keep their own shapes and blank strings', async () => {
		const json = (body: object) =>
			new ProjectRequest().validate(
				new Request('http://example.test/projects', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body),
				}),
			);

		await expect(json({ name: 'Website', status: 'open', members: [1] })).resolves.toEqual({
			name: 'Website',
			status: 'open',
			members: [1],
		});
		await expect(json({ name: ['Website'], status: 'open' })).rejects.toThrow(ValidationError);
		await expect(json({ name: 'Website', status: 'open', billing: '' })).rejects.toThrow(
			ValidationError,
		);
		await expect(json({ name: 'Website', status: 'open', members: '1' })).rejects.toThrow(
			ValidationError,
		);
	});
});

test('a jsonRule field of a form is read as JSON, and a JSON body is taken as it is', async () => {
	const Settings = WebFormRequest.rules({
		required: [present(), jsonRule()],
		cleared: [nullable(), jsonRule()],
		defaulted: [sometimes(), present(), jsonRule()],
	});

	const form = (values: Record<string, string>) =>
		new Settings().validate(
			new Request('http://test.local/settings', {
				method: 'POST',
				body: new URLSearchParams(values),
			}),
		);

	expect(await form({ required: '{"a":[1]}', cleared: ' ' })).toEqual({
		required: { a: [1] },
		cleared: null,
	});
	await expect(form({ required: '1', cleared: '', defaulted: '' })).rejects.toMatchObject({
		details: { defaulted: ['"defaulted" is required.'] },
	});
	await expect(form({ required: '', cleared: '{', defaulted: 'null' })).rejects.toMatchObject({
		details: { cleared: ['"cleared" must be valid JSON.'] },
	});
	await expect(form({ required: '', cleared: '', defaulted: 'null' })).rejects.toMatchObject({
		details: {
			required: ['"required" is required.'],
			defaulted: ['"defaulted" is required.'],
		},
	});

	const posted = new Request('http://test.local/settings', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ required: '{', cleared: null }),
	});

	expect(await new Settings().validate(posted)).toEqual({ required: '{', cleared: null });
});

test('a blank input of a pattern that refuses empty text is not filled in', async () => {
	const Keys = WebFormRequest.rules({
		cleared: [nullable(), stringRule(), pattern(/^[0-9]+$/)],
		kept: [nullable(), stringRule(), pattern(/^[0-9]*$/)],
		needed: [required(), stringRule(), pattern(/^[0-9]+$/g)],
	});

	const form = (values: Record<string, string>) =>
		new Keys().validate(
			new Request('http://test.local/keys', { method: 'POST', body: new URLSearchParams(values) }),
		);

	expect(await form({ cleared: ' ', kept: '', needed: '1' })).toEqual({
		cleared: null,
		kept: '',
		needed: '1',
	});
	await expect(form({ cleared: '', kept: '', needed: '' })).rejects.toMatchObject({
		details: { needed: ['"needed" is required.'] },
	});
});
