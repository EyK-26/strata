/** JSON Schema keywords remain extensible; metadata cannot contain executable values. */
type OpenApiJson =
	null | boolean | number | string | OpenApiJson[] | { [key: string]: OpenApiJson | undefined };

type OpenApiSchema = boolean | { [keyword: string]: OpenApiJson | undefined };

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
	readonly etag?: boolean;
	readonly etagEnabled: boolean;
	readonly requireIfMatch?: boolean;
	readonly conceal?: boolean;
}

interface RegisteredRoute {
	readonly method: string;
	readonly path: string;
	readonly middleware: readonly string[];
	readonly implicitHead?: boolean;
	readonly credentials?: RouteCredentials;
	readonly model?: RouteModelContract;
	/** The status of a statically declared response, where the transport knows it. */
	readonly responseStatus?: number;
	readonly openApi?: Readonly<OpenApiOperation>;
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
	RouteModelContract,
};
