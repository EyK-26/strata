import { errorResponse } from '#core/http/response';

/** Answer what a handler throws the way the framework's routes do. */
export function withJsonErrorHandling<THandler extends (request: Request) => unknown>(
	handler: THandler,
): (...args: Parameters<THandler>) => Promise<Response>;

export function withJsonErrorHandling<TArgs extends unknown[]>(
	handler: (...args: TArgs) => Response | Promise<Response>,
): (...args: TArgs) => Promise<Response>;

export function withJsonErrorHandling(handler: (...args: unknown[]) => unknown) {
	return async (...args: unknown[]) => {
		try {
			return (await handler(...args)) as Response;
		} catch (error) {
			return errorResponse(error);
		}
	};
}
