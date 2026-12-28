/**
 * `useForm`, `Form` and `route` for React pages. The same code runs in the server render and in
 * the browser, so this module imports nothing but React, the pure path templates and the lookup of a
 * text.
 */
import {
	type ChangeEvent,
	createElement,
	type FormEvent,
	type FormHTMLAttributes,
	Fragment,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from 'react';

import {
	type FrameworkText,
	type Language,
	translate,
	type Values as TextValues,
} from '#core/language/translate';
import type { PageLinks } from '#core/pagination';

import type { FormFields, FormName, FormOptions } from './router/formTypes';
import type { RouteRegistry, UrlOf } from './router/types';
import { buildRouteUrl, parsePathTemplate, type RouteValue } from './router/urls';

// The browser's own names, only as far as this module uses them: the DOM types would otherwise
// become global for the whole server program.
interface Xhr {
	open(method: string, url: string): void;
	setRequestHeader(name: string, value: string): void;
	send(body: FormData): void;
	getResponseHeader(name: string): string | null;
	readonly status: number;
	readonly responseText: string;
	readonly upload: {
		onprogress(event: { lengthComputable: boolean; loaded: number; total: number }): void;
	};
	onloadend(): void;
}

/** An input, select or textarea. */
interface Control {
	readonly type: string;
	readonly value: string;
	readonly checked: boolean;
	/** What the server rendered: a control that differs was changed by the visitor. */
	readonly defaultValue: string;
	readonly defaultChecked: boolean;
	readonly files: ArrayLike<File> | null;
	readonly options: ArrayLike<{ value: string; selected: boolean; defaultSelected: boolean }>;
}

type Named = Control & { getAttribute(name: string): string | null; focus?(): void };

declare const HTMLFormElement: { readonly prototype: object };

/**
 * A control's name replaces the property of its form (`elements`, `action`), so the controls are
 * read through the prototype.
 */
function controlsOf(form: object): Named[] {
	return Array.from(Reflect.get(HTMLFormElement.prototype, 'elements', form));
}

type Restored = (event: { persisted: boolean }) => void;

declare const XMLHttpRequest: new () => Xhr;

declare const document: { readonly activeElement: unknown; readonly body: unknown };

declare const window: {
	addEventListener(type: 'pageshow', listener: Restored): void;
	removeEventListener(type: 'pageshow', listener: Restored): void;
	readonly location: {
		reload(): void;
		readonly href: string;
		readonly pathname: string;
		readonly search: string;
		assign(url: string): void;
	};
};

/** The method and path of a named route. */
type PageRoute = readonly [method: string, path: string];

/** What the server gives the page it renders, besides its own data. */
interface PageState {
	readonly csrfToken: string;
	readonly language: Language;
	route(name: string): PageRoute | undefined;
	/** The form post this page is answering, and what it left behind. */
	readonly posted?: { readonly verb: string; readonly action: string };
	readonly errors: Readonly<Record<string, readonly string[]>>;
	readonly old: Readonly<Record<string, string | readonly string[]>>;
}

let current: PageState | undefined;

/** What the visitor had typed into a textarea when its page began to hydrate. */
const typed = new WeakMap<object, string>();

/** React writes the server's text back over a textarea as it hydrates it. */
function keepTyped(area: object, value: string): void {
	typed.set(area, value);
}

/** The browser shows one page: its state is set once, before hydration. */
function setPageState(state: PageState): void {
	current = state;
}

/** A server render is synchronous, so the state of one page never reaches another. */
function withPageState<T>(state: PageState, render: () => T): T {
	const previous = current;

	current = state;

	try {
		return render();
	} finally {
		current = previous;
	}
}

function pageState(): PageState {
	if (!current) {
		throw new Error('useForm, Form, route and useLanguage work inside a page or its layout.');
	}

	return current;
}

function resolveRoute(page: PageState, name: string, params: Record<string, RouteValue> = {}) {
	const found = page.route(name);

	if (!found) {
		throw new Error(
			`Unknown route "${name}". In the browser, a page knows the route names written in its files.`,
		);
	}

	const [method, target] = found;

	// An account form keeps the query of its page, which is no part of the path template.
	const [path = '', ...query] = target.split('?');

	return {
		method,
		path: [buildRouteUrl(parsePathTemplate(path), params, name), ...query].join('?'),
	};
}

/** The URL of a named route. */
const route: UrlOf<RouteRegistry> = (name: string, params?: Record<string, RouteValue>) =>
	resolveRoute(pageState(), name, params).path;

/**
 * The language of the page: its tag, and `t` for the texts it shows. It is the same in the server
 * render and in the browser; changing it takes a page load.
 */
function useLanguage() {
	const { tag, messages } = pageState().language;

	return {
		language: tag,
		t: (text: string, values?: TextValues) => translate(messages, text, values),
	};
}

type Values = Record<string, unknown>;

type Errors<Field extends string> = Partial<Record<Field | 'form', string>>;

interface FieldProps {
	id: string;
	name: string;
	value?: string | string[];
	checked?: boolean;
	multiple?: boolean;
	// A method, so that the props fit `<input>`, `<select>` and `<textarea>` alike.
	onChange(event: ChangeEvent<HTMLElement>): void;
	'aria-invalid'?: true;
	'aria-describedby'?: string;
}

interface FormHandle<Fields extends object> {
	readonly values: Fields;
	set<Field extends keyof Fields>(field: Field, value: Fields[Field]): void;
	/**
	 * The first message of each refused field. `form` is for the form as a whole, and for a
	 * refused name the form has no field for.
	 */
	readonly errors: Errors<keyof Fields & string>;
	setError(field: (keyof Fields & string) | 'form', message: string): void;
	/** Put fields, or every field, back to their initial values and drop their errors. */
	reset(...fields: (keyof Fields & string)[]): void;
	readonly processing: boolean;
	/** How much of the request has been sent, from 0 to 1. */
	readonly progress: number | null;
	/** The props of the input of a field; `option` for one box or radio of several. */
	field(name: keyof Fields & string, option?: string): FieldProps;
	/** The id of the element that shows the error of a field. */
	errorId(name: (keyof Fields & string) | 'form'): string;
}

/** What `<Form>` alone reads from a handle. */
interface FormTarget {
	readonly action: string;
	readonly multipart: boolean;
	readonly csrfToken: string;
	/** Absent when the browser posts the form itself. */
	readonly submit?: (event: FormEvent<object>) => void;
	/** Take over what the controls hold: a visitor may type before the script has run. */
	adopt(form: object): void;
}

/** The values a refused post left, in the shape of the initial ones. */
function restore(initial: Values, page: PageState): Values {
	return Object.fromEntries(
		Object.entries(initial).map(([name, value]) => {
			const old = page.old[name];

			// Not kept: a sensitive name, a value too long, or a route with no input class.
			if (old === undefined) {
				return [name, value];
			}

			if (typeof value === 'boolean') {
				return [name, !['', 'false', 'off'].includes(String(old))];
			}

			if (Array.isArray(value)) {
				return [name, [old].flat()];
			}

			// An empty list: the form posted nothing for it.
			const nothing = Array.isArray(old) && old.length === 0;

			return [name, nothing || value instanceof File || value === null ? value : old];
		}),
	);
}

function appendValue(data: FormData, name: string, value: unknown): void {
	if (Array.isArray(value)) {
		for (const entry of value) {
			data.append(`${name}[]`, String(entry));
		}
	} else if (value instanceof Blob) {
		data.append(name, value);
	} else if (value === true) {
		data.append(name, 'on');
	} else if (value !== false && value !== null && value !== undefined) {
		data.append(name, String(value));
	}
}

interface Answer {
	readonly status: number;
	readonly location: string | null;
	readonly body: unknown;
}

function send(
	url: string,
	data: FormData,
	csrfToken: string,
	progress: (part: number) => void,
): Promise<Answer> {
	return new Promise((resolve) => {
		const request = new XMLHttpRequest();

		request.open('POST', url);
		request.setRequestHeader('accept', 'application/json');
		request.setRequestHeader('x-csrf-token', csrfToken);
		request.setRequestHeader('strata-form', '1');

		request.upload.onprogress = (event) => {
			if (event.lengthComputable) {
				progress(event.loaded / event.total);
			}
		};

		request.onloadend = () => {
			let body: unknown;

			try {
				body = JSON.parse(request.responseText);
			} catch {
				body = undefined;
			}

			resolve({
				status: request.status,
				location: request.getResponseHeader('strata-location'),
				body,
			});
		};

		request.send(data);
	});
}

function firstMessages(errors: unknown): Record<string, string> {
	return Object.fromEntries(
		Object.entries(Object(errors)).map(([field, messages]) => [
			field,
			String([messages].flat()[0]),
		]),
	);
}

/** What the page should show for an answer that does not leave it. */
function refusals({ status, body }: Answer, { messages }: Language): Record<string, string> {
	const own = (text: FrameworkText) => translate(messages, text);

	const details: unknown = Reflect.get(Object(body), 'details');

	if (status === 422 && details && Object.keys(details).length > 0) {
		return firstMessages(details);
	}

	if (Reflect.get(Object(body), 'code') === 'csrf_token_mismatch') {
		return { form: own('This page has expired, reload it.') };
	}

	const message: unknown = Reflect.get(Object(body), 'error');

	return {
		form: typeof message === 'string' ? message : own('The request failed. Try again.'),
	};
}

/** Where an answer sends the visitor instead of back to the form. */
function destination({ status, location }: Answer): string | undefined {
	const here = encodeURIComponent(`${window.location.pathname}${window.location.search}`);

	if (status === 204) {
		return location ?? window.location.href;
	}

	if (status === 401) {
		return `/login?redirect=${here}`;
	}

	return status === 423 ? `/confirm-password?redirect=${here}` : undefined;
}

function inputValue(input: Control): unknown {
	if (input.type === 'file') {
		return input.files?.[0] ?? null;
	}

	if (input.type === 'select-multiple') {
		return Array.from(input.options)
			.filter(({ selected }) => selected)
			.map(({ value }) => value);
	}

	return input.value;
}

function changed(input: Control, previous: unknown, option?: string): unknown {
	if (option !== undefined) {
		if (!Array.isArray(previous)) {
			return option;
		}

		return input.checked ? [...previous, option] : previous.filter((entry) => entry !== option);
	}

	return input.type === 'checkbox' ? input.checked : inputValue(input);
}

function fieldName(control: Named): string | undefined {
	return control.getAttribute('name')?.replace(/\[\]$/, '');
}

const BUTTONS: ReadonlySet<string> = new Set(['submit', 'button', 'reset', 'image']);

function isChoice({ type }: Control): boolean {
	return type === 'checkbox' || type === 'radio';
}

/** Whether a control no longer holds what the server rendered in it. */
function touched(input: Control): boolean {
	if (isChoice(input)) {
		return input.checked !== input.defaultChecked;
	}

	if (input.type === 'file') {
		return (input.files?.length ?? 0) > 0;
	}

	if (input.type === 'select-multiple') {
		return Array.from(input.options).some((o) => o.selected !== o.defaultSelected);
	}

	if (input.type === 'select-one') {
		const options = Array.from(input.options);

		// With no option marked, a browser shows the first.
		const rendered = Math.max(
			options.findIndex((o) => o.defaultSelected),
			0,
		);

		return options.findIndex((o) => o.selected) !== rendered;
	}

	return input.value !== input.defaultValue;
}

/** The value of a field as the visitor left its controls; undefined when they are as rendered. */
function entered(controls: readonly Named[], initial: unknown): unknown {
	const [first] = controls;

	if (!first || !controls.some(touched)) {
		return undefined;
	}

	const choices = controls.filter(isChoice);

	const [choice] = choices;

	if (!choice) {
		// A list kept in several inputs, one entry each.
		return Array.isArray(initial) && first.type !== 'select-multiple'
			? controls.map(({ value }) => value)
			: inputValue(first);
	}

	const chosen = choices.filter(({ checked }) => checked).map(({ value }) => value);

	if (Array.isArray(initial)) {
		return chosen;
	}

	if (typeof initial === 'boolean' && choice.type === 'checkbox') {
		return choice.checked;
	}

	return chosen[0] ?? '';
}

/** The state of one form of a named route that writes. */
function useForm<Name extends FormName>(
	name: Name,
	initial: FormFields<Name>,
	...[options]: FormOptions<Name>
): FormHandle<FormFields<Name>> {
	type Fields = FormFields<Name>;

	const page = pageState();

	const { method, path } = resolveRoute(page, name, options?.params);

	// Two forms on one page never show each other's errors.
	const mine = page.posted?.verb === method && page.posted.action === path;

	const start: Values = initial;

	const [raw, setRaw] = useState<Values>(() => (mine ? restore(start, page) : start));

	const [errors, setErrors] = useState<Record<string, string>>(() =>
		mine ? firstMessages(page.errors) : {},
	);

	const [processing, setProcessing] = useState(false);

	const [progress, setProgress] = useState<number | null>(null);

	// The fields a number input edits: they hold its text, and `values` gives the number.
	const [numeric, setNumeric] = useState<ReadonlySet<string>>(() => new Set());

	const noteNumber = (field: string, type: string) => {
		if (type === 'number') {
			setNumeric((previous) => (previous.has(field) ? previous : new Set([...previous, field])));
		}
	};

	// Set at once, unlike `processing`: two submits may come before the next render.
	const busy = useRef(false);

	useEffect(() => {
		// The back/forward cache brings the page back as it was left, in the middle of a submit.
		const restored: Restored = ({ persisted }) => {
			if (persisted) {
				busy.current = false;
				setProcessing(false);
				setProgress(null);
			}
		};

		window.addEventListener('pageshow', restored);

		return () => window.removeEventListener('pageshow', restored);
	}, []);

	const action = method === 'POST' ? path : `${path}?_method=${method}`;

	const adopt = (form: object) => {
		const controls = controlsOf(form).filter((control) => !BUTTONS.has(control.type));

		const found = Object.entries(start).flatMap(([field, initialValue]) => {
			const own = controls.filter((control) => fieldName(control) === field);

			for (const { type } of own) {
				noteNumber(field, type);
			}

			const value = entered(own, initialValue);

			return value === undefined ? [] : [[field, value] as const];
		});

		setRaw((previous) => ({ ...previous, ...Object.fromEntries(found) }));
	};

	const id = useId();

	// A refusal no field of the form can show is shown for the form.
	const orphan = Object.entries(errors).find(
		([field]) => field !== 'form' && !Object.hasOwn(start, field),
	)?.[1];

	const shownErrors =
		orphan === undefined || errors.form !== undefined ? errors : { ...errors, form: orphan };

	const values: Fields = { ...initial };

	for (const [field, value] of Object.entries(raw)) {
		const number =
			(typeof start[field] === 'number' || numeric.has(field)) &&
			typeof value === 'string' &&
			value !== '';

		Reflect.set(values, field, number ? Number(value) : value);
	}

	const errorId = (field: string) => `${id}${field}-error`;

	const focusInvalid = (form: object, invalid: Record<string, string>) => {
		const control = controlsOf(form).find((candidate) => {
			const field = fieldName(candidate);

			return field !== undefined && Object.hasOwn(invalid, field);
		});

		control?.focus?.();
	};

	const submit = async (event: FormEvent<object>) => {
		event.preventDefault();

		const form: object = Object(event.currentTarget);

		if (busy.current) {
			return;
		}

		busy.current = true;

		const focused = document.activeElement;

		const submitter: unknown = Reflect.get(event.nativeEvent, 'submitter');

		// A browser's `FormData` reads the form; the server's type of the same name takes nothing.
		const data: FormData = Reflect.construct(FormData, [
			form,
			Object(submitter) === submitter ? submitter : null,
		]);

		// The controls are sent as a browser sends them, the clicked button among them; only a
		// field that no element of the form carries comes from the state.
		const carried = new Set(controlsOf(form).map(fieldName));

		for (const [field, value] of Object.entries(raw)) {
			if (Object.hasOwn(start, field) && !carried.has(field)) {
				appendValue(data, field, value);
			}
		}

		setProcessing(true);
		setErrors({});

		const answer = await send(action, data, page.csrfToken, setProgress);

		const next = destination(answer);

		if (next !== undefined) {
			const target = new URL(next, window.location.href).href;

			// A URL that differs from this page's by its fragment alone is only scrolled to.
			const scrolled =
				target.includes('#') && target.split('#')[0] === window.location.href.split('#')[0];

			window.location.assign(next);

			if (scrolled) {
				window.location.reload();
			}

			return;
		}

		const refused = refusals(answer, page.language);

		busy.current = false;
		setProcessing(false);
		setProgress(null);
		setErrors(refused);

		// A visitor who has moved on keeps the focus.
		if (document.activeElement === focused || document.activeElement === document.body) {
			focusInvalid(form, refused);
		}
	};

	const handle: FormHandle<Fields> & { readonly target: FormTarget } = {
		values,
		set: (field, value) => setRaw((previous) => ({ ...previous, [field]: value })),
		errors: Object.assign<Errors<keyof Fields & string>, Record<string, string>>({}, shownErrors),
		setError: (field, message) => setErrors((previous) => ({ ...previous, [field]: message })),
		reset: (...fields) => {
			const names: string[] = fields.length ? fields : Object.keys(start);

			setRaw((previous) => ({
				...previous,
				...Object.fromEntries(names.map((field) => [field, start[field]])),
			}));
			setErrors((previous) =>
				Object.fromEntries(
					Object.entries(previous).filter(([field]) => fields.length && !names.includes(field)),
				),
			);
		},
		processing,
		progress,
		field: (field, option) => {
			const value = raw[field];

			const initialValue = start[field];

			const props: FieldProps = {
				id: `${id}${field}${option === undefined ? '' : `-${option}`}`,
				name: field,
				onChange: (event) => {
					// The event is read now: an updater may run after the input has changed again.
					const input: Control = Object(event.target);

					const next = changed(input, raw[field], option);

					noteNumber(field, input.type);

					setRaw((previous) => ({ ...previous, [field]: next }));
				},
				...(Object.hasOwn(errors, field)
					? { 'aria-invalid': true, 'aria-describedby': errorId(field) }
					: {}),
			};

			if (option !== undefined) {
				props.value = option;
				// An option is text, whatever the field holds.
				props.checked = [value].flat().map(String).includes(option);
			} else if (typeof initialValue === 'boolean') {
				props.checked = value === true;
			} else if (Array.isArray(initialValue)) {
				props.multiple = true;
				props.value = [value].flat().map(String);
			} else if (initialValue !== null && !(initialValue instanceof File)) {
				props.value = String(value);
			}

			return props;
		},
		errorId,
		target: {
			action,
			multipart: Object.values(start).some((value) => value === null || value instanceof File),
			csrfToken: page.csrfToken,
			// An account route answers with a page or a redirect, which a plain post follows.
			submit: name.startsWith('auth.') ? undefined : (event) => void submit(event),
			adopt,
		},
	};

	return handle;
}

type FormProps<Fields extends object> = Omit<
	FormHTMLAttributes<HTMLFormElement>,
	'action' | 'method' | 'encType' | 'onSubmit'
> & { readonly form: FormHandle<Fields>; readonly children?: ReactNode };

/** The `<form>` of a `useForm`: it posts with and without JavaScript. */
function Form<Fields extends object>({ form, children, ...attributes }: FormProps<Fields>) {
	const { action, multipart, csrfToken, submit, adopt }: FormTarget = Reflect.get(form, 'target');

	const element = useRef(null);

	// Once, when the form has mounted: hydration leaves what the visitor entered on screen.
	// biome-ignore lint/correctness/useExhaustiveDependencies: at mount only; a later run would read back what React wrote.
	useEffect(() => {
		const mounted: object = Object(element.current);

		for (const control of controlsOf(mounted)) {
			const value = typed.get(control);

			if (value !== undefined) {
				Reflect.set(control, 'value', value);
			}
		}

		adopt(mounted);
	}, []);

	return createElement(
		'form',
		{
			ref: element,
			// The server's messages are shown, the same with and without JavaScript.
			noValidate: true,
			...attributes,
			action,
			method: 'post',
			encType: multipart ? 'multipart/form-data' : undefined,
			onSubmit: submit,
		},
		createElement('input', { type: 'hidden', name: '_token', value: csrfToken }),
		children,
	);
}

/** The links between the pages of a list, from what `links()` of a paginated result gave the page. */
function Pagination({ page }: { page: PageLinks }) {
	const { t } = useLanguage();

	const link = (href: string, text: FrameworkText) => createElement('a', { href }, t(text));

	return createElement(
		Fragment,
		null,
		page.last &&
			createElement(
				'p',
				null,
				t('This page does not exist.'),
				' ',
				link(page.last, 'Go to the last page'),
			),
		createElement(
			'p',
			null,
			page.previous && link(page.previous, 'Previous'),
			' ',
			page.next && link(page.next, 'Next'),
		),
	);
}

export type { FieldProps, FormFields, FormHandle, FormName, PageLinks, PageRoute, PageState };
export { Form, keepTyped, Pagination, route, setPageState, useForm, useLanguage, withPageState };
