type RouteRequest<TParams extends Record<string, string>> = Request & {
	params: TParams;
};

export type { RouteRequest };
