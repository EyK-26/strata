/** JSON Schema keywords remain extensible; metadata cannot contain executable values. */
type OpenApiJson =
	null | boolean | number | string | OpenApiJson[] | { [key: string]: OpenApiJson | undefined };

type OpenApiSchema =
	| boolean
	| {
			[keyword: string]: OpenApiJson | undefined;
			readonly nullable?: never;
			readonly properties?: { [name: string]: OpenApiSchema };
			readonly items?: OpenApiSchema;
	  };

interface OpenApiParameter {
	name: string;
	in: 'header' | 'query' | 'path' | 'cookie';
	required?: boolean;
	description?: string;
	style?:
		'matrix' | 'label' | 'form' | 'simple' | 'spaceDelimited' | 'pipeDelimited' | 'deepObject';
	explode?: boolean;
	allowReserved?: boolean;
	schema: OpenApiSchema;
}

interface OpenApiMediaType {
	schema?: OpenApiSchema;
	example?: OpenApiJson;
	encoding?: Record<string, OpenApiJson>;
	/** Preserve bytes from a caller-encoded request body. */
	'x-strata-raw-body'?: true;
}

interface OpenApiResponse {
	description: string;
	headers?: Record<string, { description?: string; schema: OpenApiSchema }>;
	content?: Record<string, OpenApiMediaType>;
}

interface OpenApiOperation {
	summary?: string;
	description?: string;
	operationId?: string;
	tags?: string[];
	deprecated?: boolean;
	parameters?: OpenApiParameter[];
	requestBody?: {
		required?: boolean;
		description?: string;
		content: Record<string, OpenApiMediaType>;
	};
	responses?: Record<string, OpenApiResponse>;
	security?: Array<Record<string, string[]>>;
}

type OpenApiRouteMap = Record<
	string,
	Partial<
		Record<
			'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'TRACE',
			OpenApiOperation
		>
	>
>;

interface RouteCredentials {
	readonly bearer: boolean;
	readonly basic?: boolean;
	readonly sessionCookies?: readonly [development: string, production: string];
	readonly csrfCookies?: readonly [development: string, production: string];
	readonly workspace?: 'required' | 'account';
}

interface RouteModelContract {
	readonly keyType?: 'string';
	readonly parameter: string;
	readonly action: string;
	/** The route shows the record to any caller: no record policy is asked. */
	readonly open?: true;
	readonly etag?: boolean;
	readonly etagEnabled: boolean;
	readonly requireIfMatch?: boolean;
	readonly conceal?: boolean;
}

/** What a route declared with `defineRoutes` says about itself. */
interface RouteDescription {
	readonly name: string;
	readonly action: string;
	/** The file and line of the declaration. */
	readonly source?: string;
	/** The module that declares the route; absent for the application's own route files. */
	readonly module?: string;
	readonly input?: Readonly<{ class: string; schema?: OpenApiSchema }>;
	readonly query?: string;
	readonly output?: OpenApiSchema;
	readonly throttle?: string;
	readonly middleware?: readonly string[];
}

/**
 * A route can opt out of both time limits for SSE or a long-running export with
 * `{ deadlineMs: false, idleTimeoutSeconds: 0 }`. The latter calls Bun's
 * `server.timeout(request, 0)` for that request only.
 */
interface RouteRequestPolicy {
	/** Override the application body limit, or use its configured upload limit. */
	readonly maxBodyBytes?: number | 'upload';
	/** Milliseconds to produce response headers. Set false for long exports or streams. */
	readonly deadlineMs?: number | false;
	/** Bun's per-request idle timeout, including during streaming. Set 0 to disable it. */
	readonly idleTimeoutSeconds?: number;
}

/**
 * Everything the kernel decided about one route: who may call it and what answers for it. The
 * transport, the boot checks, the OpenAPI document and the command line read these fields.
 */
interface RouteRecord {
	readonly surface: 'api' | 'web';
	/**
	 * What a signed-in user with no membership of the workspace is here: refused (`member`), an
	 * account without a role (`account`) or a guest (`visitor`). `identity` routes reach account
	 * data alone, with any credential; `scim` routes authenticate for themselves.
	 */
	readonly audience: 'visitor' | 'account' | 'member' | 'identity' | 'scim';
	readonly auth: 'none' | 'guest' | 'account' | 'required' | 'verified';
	/** A write needs the CSRF token. */
	readonly csrf: boolean;
	/**
	 * What an opaque token does here. `identity` and `admit` let it name its user; `identity` is
	 * said by the route itself. `refuse` refuses the request, and `ignore` serves the caller as no
	 * user because the route asks nothing about who is calling.
	 */
	readonly tokens: 'identity' | 'admit' | 'refuse' | 'ignore';
	readonly passwordConfirm: boolean;
	readonly admin: boolean;
	/** Required of every credential. */
	readonly ability?: string;
	/** Required of bearer and API tokens only. */
	readonly tokenAbility?: string;
	/** A check without a record. */
	readonly policy?: Readonly<{ resource: string; action: string }>;
	/** Of a signed route, the other paths its signature may name. */
	readonly signed: false | readonly string[];
	/** The limit that counts the route: `api`, `register` or a registered throttle. */
	readonly throttle?: string;
	readonly request?: RouteRequestPolicy;
	readonly credentials?: RouteCredentials;
	readonly openApi?: Readonly<OpenApiOperation>;
	readonly model?: RouteModelContract;
	readonly declared?: RouteDescription;
}

interface RegisteredRoute {
	readonly method: string;
	readonly path: string;
	readonly implicitHead?: boolean;
	/** The record's operation, with what the route map declared for it. */
	readonly openApi?: Readonly<OpenApiOperation>;
	/** Absent for what the kernel did not compose, such as a served file. */
	readonly record?: RouteRecord;
}

export type {
	OpenApiJson,
	OpenApiMediaType,
	OpenApiOperation,
	OpenApiParameter,
	OpenApiResponse,
	OpenApiRouteMap,
	OpenApiSchema,
	RegisteredRoute,
	RouteCredentials,
	RouteDescription,
	RouteModelContract,
	RouteRecord,
	RouteRequestPolicy,
};
