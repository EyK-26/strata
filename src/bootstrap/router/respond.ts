/** Turns what a handler returned into the response of its surface. */
import { Model } from '@getstrata/core/database/model';
import { etagFromModel } from '@getstrata/core/http/etag';
import { flashResponse } from '@getstrata/core/http/flashSession';
import { readFormState } from '@getstrata/core/http/formState';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { redirectResponse } from '@getstrata/core/view';

import { isPlain } from './snapshot';
import type { OutputResource, RouteOutput } from './types';
import { RedirectResult, ViewResult } from './values';

interface ResponsePlan {
	readonly name: string;
	readonly surface: 'api' | 'web';
	readonly output?: RouteOutput;
	/** `output` is the resource's: the route declares none. */
	readonly inheritsOutput?: boolean;
	readonly pagination: boolean;
	/** The records of a resource are the visitor’s: no cache may keep what is sent. */
	readonly noStore?: boolean;
	readonly status: number;
	/** A write whose returned record is sent with its row `ETag`. */
	readonly rowEtag?: boolean;
}

/** Deep enough for any real document, and a stop for cyclic ones. */
const MAX_DEPTH = 64;

function refusal(plan: ResponsePlan, message: string, cause?: unknown): TypeError {
	const advice = plan.inheritsOutput
		? ' It has the "output" of its resource: declare its own, or return a Response.'
		: '';

	return new TypeError(`Route "${plan.name}" ${message}${advice}`, { cause });
}

/**
 * Plain data only: a model or any other class instance is refused wherever it is nested, so no
 * column is sent that no output resource declares.
 */
function assertPlain(plan: ResponsePlan, value: unknown, depth: number): void {
	if (value === null || typeof value !== 'object') {
		if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
			throw refusal(plan, `returned a ${typeof value}, which has no JSON form.`);
		}

		return;
	}

	if (depth > MAX_DEPTH) {
		throw refusal(plan, 'returned a cyclic or too deeply nested value.');
	}

	if (value instanceof Date) {
		if (Object.getPrototypeOf(value) !== Date.prototype || Object.hasOwn(value, 'toJSON')) {
			throw refusal(plan, 'returned a date that serializes as something else.');
		}

		return;
	}

	// A model has `toJSON` too: what it needs to hear is that the route declares no output.
	const made = value.constructor?.name || 'class';

	if (!Array.isArray(value) && !isPlain(value)) {
		throw refusal(
			plan,
			`returned a ${made} instance. Declare "output" on the route so that only its fields are sent, or return plain data.`,
		);
	}

	// `toJSON`, enumerable or not, decides what is sent instead of the properties checked here.
	if (typeof Reflect.get(value, 'toJSON') === 'function') {
		throw refusal(plan, 'returned a value with toJSON: return the data to send.');
	}

	if (Array.isArray(value)) {
		for (const entry of value) {
			assertPlain(plan, entry, depth + 1);
		}

		return;
	}

	for (const key in value) {
		assertPlain(plan, Reflect.get(value, key), depth + 1);
	}
}

function isPage(value: unknown): value is { data: unknown[]; meta: object } {
	if (!isPlain(value)) {
		return false;
	}

	const meta: unknown = Reflect.get(value, 'meta');

	return (
		Array.isArray(Reflect.get(value, 'data')) &&
		!!meta &&
		typeof meta === 'object' &&
		'per_page' in meta
	);
}

function one(plan: ResponsePlan, resource: OutputResource, value: unknown): object {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw refusal(
			plan,
			`declares one "output" record and returned ${Array.isArray(value) ? 'a list' : String(value)}.`,
		);
	}

	if (!plan.inheritsOutput) {
		return resource(value);
	}

	try {
		return resource(value);
	} catch (error) {
		throw refusal(
			plan,
			`returned what its "output" cannot serialize: ${error instanceof Error ? error.message : String(error)}.`,
			error,
		);
	}
}

/** The JSON document of a returned value: serialized by the declared output, or plain already. */
function document(plan: ResponsePlan, value: unknown): unknown {
	const { output, pagination } = plan;

	if (!output) {
		assertPlain(plan, value, 0);

		return value;
	}

	let result: unknown;

	if (typeof output !== 'function') {
		if (!Array.isArray(value)) {
			throw refusal(plan, 'declares a list "output" and returned something else.');
		}

		const [resource] = output;

		result = value.map((entry) => one(plan, resource, entry));
	} else if (pagination) {
		if (!isPage(value)) {
			throw refusal(plan, 'declares pagination and returned no page: return a paginate() result.');
		}

		result = { data: value.data.map((entry) => one(plan, output, entry)), meta: value.meta };
	} else {
		if (isPage(value)) {
			throw refusal(plan, 'returned a page: declare pagination: true.');
		}

		result = one(plan, output, value);
	}

	assertPlain(plan, result, 0);

	return result;
}

/** The declared shape of a response, as part of what a stored copy was made with. */
function outputShape({ output, pagination }: ResponsePlan): unknown {
	const resources = typeof output === 'function' ? [output] : (output ?? []);

	return [pagination, typeof output, ...resources.map((resource) => resource.schema)];
}

/** A page shows what a refused post from it left behind, once. */
async function page(
	{ page: component, data, options }: ViewResult,
	request: Request,
	views: import('@getstrata/core/view').ViewRenderer,
): Promise<Response> {
	const form = readFormState(request);

	const response = await views.render(component, data, {
		...options,
		request,
		form: form?.state,
	});

	if (form) {
		response.headers.append('set-cookie', form.consume);
		response.headers.set('cache-control', 'private, no-store');
	}

	return response;
}

function respond(
	plan: ResponsePlan,
	value: unknown,
	request: Request,
	views: () => import('@getstrata/core/view').ViewRenderer,
): Response | Promise<Response> {
	if (value instanceof Response) {
		return value;
	}

	if (value instanceof ViewResult) {
		// Only a redirect tells `<Form>` what to show next; the write is taken back with this.
		if (request.headers.get('strata-form') === '1') {
			throw refusal(
				plan,
				'returned a page to a form with JavaScript: redirect(), or post from a page without hydrate.',
			);
		}

		return page(value, request, views());
	}

	if (value instanceof RedirectResult) {
		const response = redirectResponse(value.location, value.status);

		if (!value.flash) {
			return response;
		}

		const options = currentRequestMeta().flashOptions;

		if (!options) {
			throw refusal(plan, 'flashes a message, which only a web route shows.');
		}

		return flashResponse(response, value.flash, options);
	}

	if (plan.surface === 'web') {
		throw refusal(plan, 'is a web route: return view(), redirect() or a Response.');
	}

	const headers = plan.noStore ? { 'Cache-Control': 'private, no-store' } : undefined;

	if (value === undefined) {
		if (plan.output || (plan.status !== 200 && plan.status !== 204)) {
			throw refusal(plan, 'returned nothing: return the data to send.');
		}

		return new Response(null, { status: 204, headers });
	}

	const data = document(plan, value);

	// The tag `show` would send for the record as this write left it.
	if (plan.rowEtag && value instanceof Model) {
		return Response.json(data, {
			status: plan.status,
			headers: { ...headers, ETag: etagFromModel(value) },
		});
	}

	return plan.status === 200 && !headers
		? Response.json(data)
		: Response.json(data, { status: plan.status, headers });
}

export type { ResponsePlan };
export { document, outputShape, respond };
