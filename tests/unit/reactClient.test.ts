/** `useForm` and hydration in a DOM: what a submit with JavaScript sends and does with the answer. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act, createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { FormHandle } from '../../src/bootstrap/react';

// The DOM, as far as the test reads it: the server program has no DOM types.
interface Element {
	innerHTML: string;
	textContent: string | null;
	value: string;
	checked: boolean;
	disabled: boolean;
	options: ArrayLike<{ selected: boolean }>;
	files: unknown;
	click(): void;
	focus(): void;
	getAttribute(name: string): string | null;
	dispatchEvent(event: Event): boolean;
}

declare const document: {
	body: Element;
	activeElement: Element | null;
	querySelector(selector: string): Element | null;
};

declare const window: {
	location: { assign(url: string): void; reload(): void; href: string };
	dispatchEvent(event: Event): boolean;
	removeEventListener(type: string, listener: unknown): void;
};

interface Sent {
	url: string;
	headers: Record<string, string>;
	data: FormData;
}

let sent: Sent;

let answer: { status: number; body?: unknown; location?: string };

/** Answers on the next turn, with half of the upload reported first. */
class Request_ {
	readonly upload: { onprogress?: (event: object) => void } = {};
	onloadend?: () => void;
	status = 0;
	responseText = '';
	#url = '';
	#headers: Record<string, string> = {};

	open(_method: string, url: string) {
		this.#url = url;
	}

	setRequestHeader(name: string, value: string) {
		this.#headers[name] = value;
	}

	getResponseHeader() {
		return answer.location ?? null;
	}

	send(data: FormData) {
		sent = { url: this.#url, headers: this.#headers, data };
		this.upload.onprogress?.({ lengthComputable: false, loaded: 0, total: 0 });
		this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
		setTimeout(() => {
			this.status = answer.status;
			this.responseText = answer.body === undefined ? '' : JSON.stringify(answer.body);
			this.onloadend?.();
		}, 0);
	}
}

const native: unknown = Reflect.get(globalThis, 'XMLHttpRequest');

beforeAll(() => {
	GlobalRegistrator.register({ url: 'https://app.test/things?page=2' });
	Reflect.set(globalThis, 'XMLHttpRequest', Request_);
	Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
});

afterAll(async () => {
	Reflect.set(globalThis, 'XMLHttpRequest', native);
	Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
	await GlobalRegistrator.unregister();
});

const initial = {
	title: 'first',
	note: 'as sent',
	count: 1 as number | '',
	quantity: '' as number | '',
	agree: false,
	tags: [] as string[],
	colors: [] as string[],
	size: 'small',
	kind: 'a',
	lines: ['one', 'two'],
	cover: null as File | null,
};

let form: FormHandle<typeof initial>;

/** `before` edits the server's HTML, as a visitor does while the script is still loading. */
async function mount(before?: () => void, messages?: Record<string, string>) {
	const { useForm, Form } = await import('../../src/bootstrap/react');

	const { hydratePage } = await import('../../src/bootstrap/react/hydrate');

	const { renderToString } = await import('react-dom/server');

	const { setPageState } = await import('../../src/bootstrap/react');

	function Page() {
		form = (useForm as unknown as (...args: unknown[]) => FormHandle<typeof initial>)(
			'things.update',
			initial,
			{
				params: { thing: 3 },
			},
		);

		const box = (name: 'tags' | 'size', option: string, type: string) =>
			h('input', {
				key: option,
				type,
				'data-is': `${name}-${option}`,
				...form.field(name, option),
			});

		return h(
			Form<typeof initial>,
			{ form, children: undefined },
			h('input', form.field('title')),
			h('textarea', form.field('note')),
			h('input', { type: 'number', ...form.field('count') }),
			h('input', { type: 'number', ...form.field('quantity') }),
			h('input', { type: 'checkbox', ...form.field('agree') }),
			box('tags', 'a', 'checkbox'),
			box('tags', 'b', 'checkbox'),
			box('size', 'large', 'radio'),
			h(
				'select',
				form.field('colors'),
				h('option', { value: 'red' }, 'red'),
				h('option', { value: 'blue' }, 'blue'),
			),
			h('input', { type: 'file', ...form.field('cover') }),
			h(
				'select',
				{ ...form.field('kind'), 'data-is': 'kind' },
				h('option', null, 'a'),
				h('option', null, 'b'),
			),
			// A list kept in several inputs, one entry each.
			...form.values.lines.map((line, index) =>
				h('input', { key: index, name: 'lines', value: line, onChange: () => {} }),
			),
			h('button', { type: 'submit', name: 'intent', value: 'save' }, 'Save'),
		);
	}

	const state = {
		csrfToken: 'token-1',
		language: { tag: messages ? 'de' : 'en', messages: messages ?? {} },
		errors: {},
		old: {},
		props: {},
		routes: { 'things.update': ['PUT', '/things/:thing'] as [string, string] },
	};

	setPageState({ ...state, route: () => state.routes['things.update'] });

	const html = renderToString(h(Page));

	document.body.innerHTML = `<div id="strata-page">${html}</div><script id="strata-state" type="application/json">${JSON.stringify(state)}</script>`;
	before?.();
	await act(async () => hydratePage(Page));
}

/** Lets the fake request answer; `act` then runs every render and effect React has queued. */
const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));

const find = (selector: string): Element => {
	const found = document.querySelector(selector);

	if (!found) {
		throw new Error(`Nothing matches ${selector}.`);
	}

	return found;
};

const change = (event: () => unknown) =>
	act(async () => {
		event();
	});

/** As a browser does it: React listens for `input` and `click`, and reads the control. */
async function type(selector: string, value: string) {
	const control = find(selector);

	const prototype = Object.getPrototypeOf(control);

	Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(control, value);
	await change(() => control.dispatchEvent(new Event('input', { bubbles: true })));
	await settled();
}

async function submit() {
	await change(() => find('button').click());
	await settled();
}

describe('a form with JavaScript', () => {
	test('refuses useForm and route outside a page, and a document without one', async () => {
		const { route, useLanguage } = await import('../../src/bootstrap/react');

		const { hydratePage } = await import('../../src/bootstrap/react/hydrate');

		expect(() => route('anything')).toThrow('inside a page or its layout');
		expect(() => useLanguage()).toThrow('inside a page or its layout');
		expect(() => hydratePage(() => null)).toThrow('holds no page to hydrate');
	});

	test('speaks the language the server rendered the page in', async () => {
		const { useLanguage, setPageState } = await import('../../src/bootstrap/react');

		const { hydratePage } = await import('../../src/bootstrap/react/hydrate');

		const { renderToString } = await import('react-dom/server');

		function Page() {
			const { language, t } = useLanguage();

			return h('p', null, `${language}: ${t('Hello, :name', { name: 'Ada' })}`);
		}

		const state = {
			csrfToken: 'token-1',
			language: { tag: 'de', messages: { 'Hello, :name': 'Hallo, :name' } },
			errors: {},
			old: {},
			props: {},
			routes: {},
		};

		setPageState({ ...state, route: () => undefined });
		document.body.innerHTML = `<div id="strata-page">${renderToString(h(Page))}</div><script id="strata-state" type="application/json">${JSON.stringify(state)}</script>`;

		const server = find('p');

		// Only what the document carries is left to hydrate from.
		setPageState({
			csrfToken: '',
			language: { tag: 'en', messages: {} },
			errors: {},
			old: {},
			route: () => undefined,
		});

		const errors = spyOn(console, 'error');

		await act(async () => hydratePage(Page));
		expect(find('p')).toBe(server);
		expect(server.textContent).toBe('de: Hallo, Ada');
		expect(errors).not.toHaveBeenCalled();
		errors.mockRestore();
	});

	test('keeps each kind of field and sends them', async () => {
		await mount();
		expect(() => form.field('title')).not.toThrow();

		await type('input[name=title]', 'second');
		await type('input[name=count]', '12');
		await type('input[name=quantity]', '5');
		await change(() => find('input[name=agree]').click());
		await change(() => find('[data-is=tags-a]').click());
		await change(() => find('[data-is=tags-b]').click());
		await settled();
		await change(() => find('[data-is=tags-a]').click());
		await change(() => find('[data-is=size-large]').click());

		const colors = find('select');

		const [, blue] = Array.from(colors.options);

		if (blue) {
			blue.selected = true;
		}

		await change(() => colors.dispatchEvent(new Event('change', { bubbles: true })));

		const file = find('input[type=file]');

		Object.defineProperty(file, 'files', { value: [new File(['x'], 'c.txt')] });
		await change(() => file.dispatchEvent(new Event('click', { bubbles: true })));
		await change(() => file.dispatchEvent(new Event('input', { bubbles: true })));
		await change(() => file.dispatchEvent(new Event('change', { bubbles: true })));
		await settled();

		expect(form.values).toMatchObject({
			title: 'second',
			count: 12,
			quantity: 5,
			agree: true,
			tags: ['b'],
			colors: ['blue'],
			size: 'large',
		});
		expect(form.values.cover?.name).toBe('c.txt');

		answer = { status: 422, body: { details: { title: ['Taken.'], count: 'Too many.' } } };
		await submit();

		expect(sent.url).toBe('https://app.test/things/3?_method=PUT');
		expect(sent.headers).toEqual({
			accept: 'application/json',
			'x-csrf-token': 'token-1',
			'strata-form': '1',
		});
		expect([...sent.data.keys()].sort()).toEqual([
			'_token',
			'agree',
			'colors',
			'count',
			'cover',
			'intent',
			'kind',
			'lines',
			'lines',
			'note',
			'quantity',
			'size',
			'tags',
			'title',
		]);
		expect(sent.data.get('agree')).toBe('on');
		expect(form.errors).toEqual({ title: 'Taken.', count: 'Too many.' });
		expect(form.processing).toBe(false);
		expect(form.progress).toBeNull();
		expect(document.activeElement?.getAttribute('name')).toBe('title');
		expect(find('input[name=title]').getAttribute('aria-describedby')).toBe(form.errorId('title'));

		// A name the form has no field for is shown for the form as a whole.
		answer = { status: 422, body: { details: { title: ['Taken.'], owner_id: ['No owner.'] } } };
		await submit();
		expect(form.errors.form).toBe('No owner.');
		expect(form.errors.title).toBe('Taken.');
	});

	test('takes over what was entered before it hydrated', async () => {
		const chosen = new File(['x'], 'early.txt');

		await mount(() => {
			find('input[name=title]').value = 'typed early';
			find('textarea').value = 'two\nlines';
			find('input[name=lines]').value = 'first line';

			const [, b] = Array.from(find('[data-is=kind]').options);

			if (b) {
				b.selected = true;
			}

			find('input[name=quantity]').value = '7';
			find('input[name=agree]').checked = true;
			find('[data-is=tags-b]').checked = true;
			find('[data-is=size-large]').checked = true;

			const [, blue] = Array.from(find('select').options);

			if (blue) {
				blue.selected = true;
			}

			Object.defineProperty(find('input[type=file]'), 'files', { value: [chosen] });
		});

		expect(form.values).toEqual({
			title: 'typed early',
			note: 'two\nlines',
			count: 1,
			quantity: 7,
			agree: true,
			tags: ['b'],
			colors: ['blue'],
			size: 'large',
			kind: 'b',
			lines: ['first line', 'two'],
			cover: chosen,
		});

		answer = { status: 500 };
		await submit();
		expect(sent.data.get('title')).toBe('typed early');
		expect(sent.data.getAll('tags')).toEqual(['b']);
	});

	test('keeps the initial values of controls nobody touched', async () => {
		await mount();

		// No option of this select was chosen: the browser shows, and would send, the first.
		expect(form.values).toEqual({ ...initial, colors: [] });
	});

	test('shows progress, sends no unticked box and ignores a second submit', async () => {
		await mount();
		answer = { status: 204, location: '/things' };

		const assign = spyOn(window.location, 'assign').mockImplementation(() => {});

		// Both before React has rendered the form as busy.
		await change(() => {
			find('button').click();

			const first = sent;

			find('button').click();
			expect(sent).toBe(first);
			expect(assign).not.toHaveBeenCalled();
		});
		await settled();

		// What a browser would send: no unticked box, and no radio where none is chosen.
		expect([...sent.data.keys()].sort()).toEqual([
			'_token',
			'colors',
			'count',
			'cover',
			'intent',
			'kind',
			'lines',
			'lines',
			'note',
			'quantity',
			'title',
		]);
		expect(assign).toHaveBeenCalledWith('/things');
		// The page is leaving: the form stays busy, and another submit sends nothing.
		expect(form.processing).toBe(true);
		expect(form.progress).toBe(0.5);

		const before = sent;

		await change(() => find('button').click());
		await settled();
		expect(sent).toBe(before);

		// Back from the back/forward cache, the page is as it was left: it may post again.
		await change(() =>
			window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false })),
		);
		await settled();
		expect(form.processing).toBe(true);
		await change(() =>
			window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })),
		);
		await settled();
		expect(form.processing).toBe(false);
		expect(form.progress).toBeNull();
		await change(() => find('button').click());
		await settled();
		expect(sent).not.toBe(before);
		assign.mockRestore();
	});

	// Assigning a URL that differs by its fragment alone only scrolls, so the page would stay busy.
	test.each([
		['no location', undefined],
		['its own URL with another fragment', '/things?page=2#saved'],
	])('reloads for a 204 with %s at a URL with a fragment', async (_case, location) => {
		await mount();
		answer = { status: 204, location };

		const assign = spyOn(window.location, 'assign').mockImplementation(() => {});

		const reload = spyOn(window.location, 'reload').mockImplementation(() => {});

		window.location.href = 'https://app.test/things?page=2#top';
		await submit();
		expect(assign).toHaveBeenCalledWith(location ?? 'https://app.test/things?page=2#top');
		expect(reload).toHaveBeenCalled();
		window.location.href = 'https://app.test/things?page=2';
		assign.mockRestore();
		reload.mockRestore();
	});

	test.each(['/things?page=3#saved', '/things?page=2'])(
		'only assigns %s, which loads by itself',
		async (location) => {
			await mount();
			answer = { status: 204, location };

			const assign = spyOn(window.location, 'assign').mockImplementation(() => {});

			const reload = spyOn(window.location, 'reload').mockImplementation(() => {});

			await submit();
			expect(assign).toHaveBeenCalledWith(location);
			expect(reload).not.toHaveBeenCalled();
			assign.mockRestore();
			reload.mockRestore();
		},
	);

	test('leaves an account form to the browser, with its errors and old input', async () => {
		const { useForm, Form, setPageState } = await import('../../src/bootstrap/react');

		const { createRoot } = await import('react-dom/client');

		setPageState({
			csrfToken: 'token-1',
			language: { tag: 'en', messages: {} },
			errors: { email: ['Taken.'] },
			old: { email: 'ada@example.com' },
			posted: { verb: 'POST', action: '/register' },
			route: () => ['POST', '/register'],
		});

		function Register() {
			const register = (
				useForm as unknown as (...args: unknown[]) => FormHandle<{
					email: string;
					password: string;
				}>
			)('auth.register', { email: '', password: '' });

			return h(Form<{ email: string; password: string }>, {
				form: register,
				children: [
					h('input', { key: 'email', ...register.field('email') }),
					h('input', { key: 'password', type: 'password', ...register.field('password') }),
					h('output', { key: 'hint' }, `${register.values.password.length} of 12`),
					h('em', { key: 'error' }, register.errors.email),
				],
			});
		}

		const root = createRoot(Object(find('body')));

		await act(async () => root.render(h(Register)));

		const before = sent;

		const event = new Event('submit', { bubbles: true, cancelable: true });

		await change(() => find('form').dispatchEvent(event));
		expect(event.defaultPrevented).toBe(false);
		expect(sent).toBe(before);
		expect(find('input[name=email]')).toHaveProperty('value', 'ada@example.com');
		expect(find('input[name=_token]')).toHaveProperty('value', 'token-1');
		expect(find('em')).toHaveProperty('textContent', 'Taken.');
		expect(find('output')).toHaveProperty('textContent', '0 of 12');
		await act(async () => root.unmount());
	});

	test('reads a number typed in a control that was not there before as a number', async () => {
		const { useForm, Form, setPageState } = await import('../../src/bootstrap/react');

		const { createRoot } = await import('react-dom/client');

		setPageState({
			csrfToken: 'token-1',
			language: { tag: 'en', messages: {} },
			errors: {},
			old: {},
			route: () => ['POST', '/things'],
		});

		let late: FormHandle<{ amount: number | '' }> | undefined;

		const { useState } = await import('react');

		// The control appears after the form has taken over what its controls held.
		function Late() {
			const [shown, show] = useState(false);

			late = (useForm as unknown as (...args: unknown[]) => NonNullable<typeof late>)(
				'things.store',
				{ amount: '' },
			);

			return h(Form<{ amount: number | '' }>, {
				form: late,
				children: shown
					? h('input', { type: 'number', ...late.field('amount') })
					: h('button', { type: 'button', onClick: () => show(true) }),
			});
		}

		const root = createRoot(Object(find('body')));

		await act(async () => root.render(h(Late)));
		await change(() => find('button').click());
		await type('input[name=amount]', '5');
		expect(late?.values.amount).toBe(5);
		await act(async () => root.unmount());
	});

	test('sends a field that no control carries from the state', async () => {
		const { useForm, Form, setPageState } = await import('../../src/bootstrap/react');

		const { createRoot } = await import('react-dom/client');

		setPageState({
			csrfToken: 'token-1',
			language: { tag: 'en', messages: {} },
			errors: {},
			old: {},
			route: () => ['POST', '/things'],
		});

		const state = {
			list: ['a', 'b'],
			on: true,
			off: false,
			nothing: null,
			file: new File(['x'], 'kept.txt'),
			text: 'kept',
		};

		function Bare() {
			const bare = (useForm as unknown as (...args: unknown[]) => FormHandle<object>)(
				'things.store',
				state,
			);

			return h(Form<object>, { form: bare, children: h('button', { type: 'submit' }) });
		}

		const root = createRoot(Object(find('body')));

		await act(async () => root.render(h(Bare)));
		answer = { status: 500 };
		await submit();

		expect([...sent.data.keys()]).toEqual(['_token', 'list[]', 'list[]', 'on', 'file', 'text']);
		expect(sent.data.get('on')).toBe('on');
		await act(async () => root.unmount());
	});

	test('stops listening when the form leaves the page', async () => {
		const { useForm, Form, setPageState } = await import('../../src/bootstrap/react');

		const { createRoot } = await import('react-dom/client');

		setPageState({
			csrfToken: 'token-1',
			language: { tag: 'en', messages: {} },
			errors: {},
			old: {},
			route: () => ['POST', '/things'],
		});

		function Short() {
			const short = (useForm as unknown as (...args: unknown[]) => FormHandle<object>)(
				'things.store',
				{},
			);

			return h(Form<object>, { form: short, children: undefined });
		}

		const removed = spyOn(window, 'removeEventListener');

		const root = createRoot(Object(find('body')));

		await act(async () => root.render(h(Short)));
		await act(async () => root.unmount());
		expect(removed.mock.calls.map(([type]) => type)).toContain('pageshow');
		removed.mockRestore();
	});

	test('leaves the focus where the visitor moved it while the post ran', async () => {
		await mount();
		answer = { status: 422, body: { details: { title: ['Taken.'] } } };
		await change(() => {
			find('button').click();
			find('input[name=count]').focus();
		});
		await settled();
		expect(document.activeElement?.getAttribute('name')).toBe('count');
	});

	test.each([
		[{ status: 204 }, 'https://app.test/things?page=2'],
		[{ status: 401 }, '/login?redirect=%2Fthings%3Fpage%3D2'],
		[{ status: 423 }, '/confirm-password?redirect=%2Fthings%3Fpage%3D2'],
	])('leaves the page for %o', async (response, destination) => {
		await mount();
		answer = response;

		const assign = spyOn(window.location, 'assign').mockImplementation(() => {});

		await submit();
		expect(assign).toHaveBeenCalledWith(destination);
		assign.mockRestore();
	});

	test.each([
		[{ status: 403, body: { code: 'csrf_token_mismatch' } }, 'This page has expired, reload it.'],
		[{ status: 403, body: { error: 'Forbidden.' } }, 'Forbidden.'],
		[{ status: 422, body: { error: 'Nothing to say.', details: {} } }, 'Nothing to say.'],
		[{ status: 500 }, 'The request failed. Try again.'],
	])('shows %o on the form', async (response, message) => {
		await mount();
		answer = response;
		await submit();
		expect(form.errors).toEqual({ form: message });
	});

	test.each([
		[{ status: 403, body: { code: 'csrf_token_mismatch' } }, 'Bitte neu laden.'],
		[{ status: 500 }, 'Fehlgeschlagen.'],
	])('words %o in the language of the page', async (response, message) => {
		await mount(undefined, {
			'This page has expired, reload it.': 'Bitte neu laden.',
			'The request failed. Try again.': 'Fehlgeschlagen.',
		});
		answer = response;
		await submit();
		expect(form.errors).toEqual({ form: message });
	});

	test('sets an error of its own and resets fields with their errors', async () => {
		await mount();
		await type('input[name=title]', 'changed');
		await type('input[name=count]', '');
		await change(() => form.setError('title', 'Too short.'));
		await change(() => form.setError('form', 'No.'));
		await change(() => form.set('size', 'large'));
		await settled();
		expect(form.values.count).toBe('');

		await change(() => form.reset('title'));
		await settled();
		expect(form.values).toMatchObject({ title: 'first', size: 'large' });
		expect(form.errors).toEqual({ form: 'No.' });

		await change(() => form.reset());
		await settled();
		expect(form.values).toMatchObject({ count: 1, quantity: '', size: 'small' });
		expect(form.errors).toEqual({});
	});
});

describe('the links between the pages of a list', () => {
	const render = async (
		page: { previous: string | null; next: string | null; last: string | null },
		messages: Record<string, string> = {},
	) => {
		const { Pagination, withPageState } = await import('../../src/bootstrap/react');

		const state = {
			csrfToken: 'token',
			language: { tag: 'de', messages },
			route: () => undefined,
			errors: {},
			old: {},
		};

		return withPageState(state, () => renderToStaticMarkup(h(Pagination, { page })));
	};

	test('are the previous and the next page, in the language of the page', async () => {
		expect(
			await render(
				{ previous: '/a?q="b"&page=1', next: '/a?page=3', last: null },
				{ Previous: 'Zurück' },
			),
		).toBe(
			'<p><a href="/a?q=&quot;b&quot;&amp;page=1">Zurück</a> <a href="/a?page=3">Next</a></p>',
		);
		expect(await render({ previous: null, next: null, last: null })).toBe('<p> </p>');
	});

	test('lead from past the end to the last page', async () => {
		expect(await render({ previous: null, next: null, last: '/a?page=2' })).toBe(
			'<p>This page does not exist. <a href="/a?page=2">Go to the last page</a></p><p> </p>',
		);
	});
});
