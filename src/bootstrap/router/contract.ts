/** What a declaration says about itself: its OpenAPI operation and what `route:show` prints. */
import type { OpenApiSchema, RouteDescription } from '#core/openapi/registeredRoute';

import type { HttpRouteContract } from '../routeContract';

import type { RouteOptions } from './types';

type Documented = Pick<
	RouteOptions,
	'input' | 'query' | 'output' | 'pagination' | 'status' | 'summary' | 'openApi'
>;

/** The operation the declaration implies; `openApi` overrides any part of it. */
function operationContract(
	options: Documented,
	summary: string,
	rowEtag = false,
): HttpRouteContract {
	const { input, query, output, pagination, status = 200, openApi } = options;

	const derived: {
		-readonly [Key in keyof HttpRouteContract]: HttpRouteContract[Key];
	} = { summary: options.summary ?? summary };

	if (input?.schema !== undefined && openApi?.requestBody === undefined) {
		derived.body = input;
	}

	if (query?.schema !== undefined) {
		derived.query = query;
	}

	if (pagination) {
		derived.pagination = true;
	}

	if (output) {
		derived.resource =
			typeof output === 'function'
				? output
				: { schema: { type: 'array', items: output[0].schema } };
		derived.status = status;
		derived.etag = rowEtag;
	} else if (status !== 200) {
		derived.responses = { [status]: { description: 'Successful response' } };
	}

	return { ...derived, ...openApi };
}

/** `projects.store` reads as "projects: store": the names as they are written. */
function routeSummary(name: string): string {
	const dot = name.lastIndexOf('.');

	return dot < 0 ? name : `${name.slice(0, dot)}: ${name.slice(dot + 1)}`;
}

function properties(schema: OpenApiSchema | undefined): OpenApiSchema | undefined {
	return typeof schema === 'object' ? schema : undefined;
}

/** A JSON-only snapshot of what the declaration names, carried by the route inventory. */
function describeRoute(
	options: Pick<RouteOptions, 'input' | 'query' | 'output' | 'throttle' | 'middleware'>,
	facts: Pick<RouteDescription, 'name' | 'action' | 'source' | 'module'>,
): RouteDescription {
	const { input, query, output, throttle, middleware } = options;

	const resource = typeof output === 'function' ? output : output?.[0];

	const inputSchema = properties(input?.schema);

	const outputSchema = properties(resource?.schema);

	return {
		name: facts.name,
		action: facts.action,
		...(facts.source ? { source: facts.source } : {}),
		...(facts.module ? { module: facts.module } : {}),
		...(input
			? { input: { class: input.name, ...(inputSchema ? { schema: inputSchema } : {}) } }
			: {}),
		...(query ? { query: query.name } : {}),
		...(outputSchema ? { output: outputSchema } : {}),
		...(throttle ? { throttle } : {}),
		...(middleware?.length
			? { middleware: middleware.map((entry) => entry.name || 'anonymous') }
			: {}),
	};
}

export { describeRoute, operationContract, routeSummary };
