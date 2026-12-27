/** A response read in full, with assertions that say what came back. */
import { assertPage } from '../react/assertPage';

const SHOWN = 2_000;

interface SentRequest {
	readonly method: string;
	readonly path: string;
	/** Who sent it, as the failure message names them. */
	readonly actor: string;
}

function shown(value: unknown): string {
	const text = typeof value === 'string' ? value : JSON.stringify(value);

	return (text ?? String(value)).slice(0, SHOWN);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether every key and item of `expected` is in `actual`; arrays keep their length. */
function contains(actual: unknown, expected: unknown): boolean {
	if (Array.isArray(expected)) {
		return (
			Array.isArray(actual) &&
			actual.length === expected.length &&
			expected.every((item, index) => contains(actual[index], item))
		);
	}

	if (isPlainObject(expected)) {
		return (
			isPlainObject(actual) &&
			Object.entries(expected).every(
				([key, value]) => Object.hasOwn(actual, key) && contains(actual[key], value),
			)
		);
	}

	return Object.is(actual, expected);
}

export class TestResponse {
	readonly status: number;
	readonly headers: Headers;
	readonly bytes: Uint8Array;
	readonly text: string;

	constructor(
		private readonly request: SentRequest,
		response: { readonly status: number; readonly headers: Headers },
		bytes: Uint8Array,
		/** What the application logged as errors while it answered with a server error. */
		private readonly serverErrors: readonly string[],
		/** The errors of a refused web form, which travel with its redirect. */
		private readonly formErrors?: Readonly<Record<string, readonly string[]>>,
	) {
		this.status = response.status;
		this.headers = response.headers;
		this.bytes = bytes;
		this.text = new TextDecoder().decode(bytes);
	}

	/** The parsed body; typed loosely, as the test asserts its shape. */
	// biome-ignore lint/suspicious/noExplicitAny: a test reads the shape it asserts.
	get json(): any {
		try {
			return JSON.parse(this.text);
		} catch {
			return this.fail('the body to be JSON');
		}
	}

	private fail(expected: string): never {
		const { method, path, actor } = this.request;

		const server = this.serverErrors.map((error) => `\n  server: ${error}`).join('');

		throw new Error(
			`Expected ${expected}; got ${this.status} from ${method} ${path} (${actor})\n  body: ${shown(this.text)}${server}`,
		);
	}

	assertStatus(status: number): this {
		return this.status === status ? this : this.fail(`status ${status}`);
	}

	assertOk(): this {
		return this.assertStatus(200);
	}

	assertCreated(): this {
		return this.assertStatus(201);
	}

	assertNoContent(): this {
		return this.assertStatus(204);
	}

	assertUnauthorized(): this {
		return this.assertStatus(401);
	}

	assertForbidden(): this {
		return this.assertStatus(403);
	}

	assertNotFound(): this {
		return this.assertStatus(404);
	}

	/** The body holds at least `expected`. */
	assertJson(expected: unknown): this {
		return contains(this.json, expected) ? this : this.fail(`JSON with ${shown(expected)}`);
	}

	assertExactJson(expected: unknown): this {
		return Bun.deepEquals(this.json, expected, true)
			? this
			: this.fail(`exactly the JSON ${shown(expected)}`);
	}

	/** `path` is dotted, as in `data.0.name`. */
	assertJsonPath(path: string, expected: unknown): this {
		let value: unknown = this.json;

		for (const key of path.split('.')) {
			if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) {
				return this.fail(`a value at "${path}"`);
			}

			value = Reflect.get(value, key);
		}

		return Bun.deepEquals(value, expected, true)
			? this
			: this.fail(`${shown(expected)} at "${path}", not ${shown(value)}`);
	}

	/** The body holds `text`, as it stands. */
	assertSee(text: string): this {
		return this.text.includes(text) ? this : this.fail(`a body with ${shown(text)}`);
	}

	/** The array at the dotted `path`, or the body itself, has `count` items. */
	assertJsonCount(count: number, path?: string): this {
		let value: unknown = this.json;

		for (const key of path?.split('.') ?? []) {
			value = isPlainObject(value) || Array.isArray(value) ? Reflect.get(value, key) : undefined;
		}

		const actual = Array.isArray(value) ? value.length : undefined;

		return actual === count
			? this
			: this.fail(
					`${count} items${path === undefined ? '' : ` at "${path}"`}${actual === undefined ? ', where there is no array' : `, not ${actual}`}`,
				);
	}

	/** A validation refusal naming every one of `fields`: a 422, or a redirect back to the form. */
	assertInvalid(...fields: string[]): this {
		const expected = `an error for ${fields.map((field) => `"${field}"`).join(' and ')}`;

		if (this.status !== 422 && !this.formErrors) {
			return this.fail(expected);
		}

		if (!this.formErrors && this.headers.get('content-type')?.includes('text/html')) {
			return this.fail(
				`${expected}, which an HTML page does not carry: send a web form as FormData or URLSearchParams, or check a page with assertSee`,
			);
		}

		const details: unknown = this.formErrors ?? this.json?.details;

		return fields.every((field) => {
			const messages: unknown = isPlainObject(details) ? details[field] : undefined;

			return Array.isArray(messages) && messages.length > 0;
		})
			? this
			: this.fail(expected);
	}

	/** The body is the page `component`, rendered by `view()` with exactly these props. */
	assertPage<Props extends object>(component: (props: Props) => void, props: NoInfer<Props>): this {
		try {
			assertPage(this.text, component, props);
		} catch (error) {
			return this.fail(`the page ${component.name}\n  ${Reflect.get(Object(error), 'message')}`);
		}

		return this;
	}

	assertRedirect(location?: string): this {
		const actual = this.headers.get('location');

		return this.status >= 300 &&
			this.status < 400 &&
			actual !== null &&
			(location === undefined || actual === location)
			? this
			: this.fail(
					`a redirect${location === undefined ? '' : ` to ${location}`}${actual === null ? '' : `, not to ${actual}`}`,
				);
	}

	assertHeader(name: string, value?: string): this {
		const actual = this.headers.get(name);

		return actual !== null && (value === undefined || actual === value)
			? this
			: this.fail(
					`the header ${name}${value === undefined ? '' : `: ${value}`}${actual === null ? '' : `, not ${actual}`}`,
				);
	}

	/** A cookie this response sets, by name; `value` is compared decoded. */
	assertCookie(name: string, value?: string): this {
		for (const header of this.headers.getSetCookie()) {
			const [pair = ''] = header.split(';');

			const equals = pair.indexOf('=');

			if (pair.slice(0, equals).trim() === name) {
				const actual = decodeURIComponent(pair.slice(equals + 1).trim());

				return value === undefined || actual === value
					? this
					: this.fail(`the cookie ${name}=${value}, not ${actual}`);
			}
		}

		return this.fail(`the cookie ${name}`);
	}
}
