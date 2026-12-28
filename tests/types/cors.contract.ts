/** Compiled by check; intentionally not executed as a runtime test. */
import {
	type CorsConfig,
	type CorsOptions,
	type CorsOptions as RootCorsOptions,
	createCorsMiddleware,
	resolveCorsConfig,
} from '#core/http/corsMiddleware';
import type { Middleware } from '#core/http/middleware';

export function corsContractFixtures(): void {
	const names = ['Idempotency-Key'] as const;

	const options: CorsOptions & RootCorsOptions = { additionalAllowedHeaders: names };

	const middleware: Middleware = createCorsMiddleware(options);

	const config: CorsConfig = resolveCorsConfig(options);

	void middleware;
	void config;
	// @ts-expect-error Header names are strings, not arbitrary metadata.
	createCorsMiddleware({ additionalAllowedHeaders: [42] });
	// @ts-expect-error A comma-separated setting belongs to env, not the typed array API.
	createCorsMiddleware({ additionalAllowedHeaders: 'X-Key' });
	// @ts-expect-error null is not an explicit header policy.
	createCorsMiddleware({ additionalAllowedHeaders: null });
}

import { resolveHttpResponsePolicy } from '#bootstrap/httpResponsePolicy';
import type { WebServerOptions } from '#bootstrap/web/server';

export function nativeCorsContract(): WebServerOptions[] {
	const policy = resolveHttpResponsePolicy({});

	return [
		{
			port: 0,
			policy: {
				...policy,
				cors: { ...policy.cors, additionalAllowedHeaders: ['X-Correlation-Id'] as const },
			},
		},
		{
			port: 0,
			policy,
			// @ts-expect-error CORS comes from the one resolved response policy, not a second option.
			cors: { additionalAllowedHeaders: ['X-Correlation-Id'] },
		},
	];
}
