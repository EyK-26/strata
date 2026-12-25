/**
 * Child process of the route inventory test: boots a generated application without a database
 * and prints every route with its security options. Run with the application as the working
 * directory and a tsconfig that resolves `@getstrata/*` to this repository's sources.
 */
import { AccountApiController } from '../../src/bootstrap/auth/accountApiController';
import { AccountWebController } from '../../src/bootstrap/auth/accountWebController';
import { SingleSignOnController } from '../../src/bootstrap/auth/enterpriseHttp';
import { HttpKernel } from '../../src/bootstrap/httpKernel';

import { generatedApplication } from './generatedApplication';

const PROBE = 'x-probe';

const throttles = new WeakMap<object, unknown>();

const scimThrottle = HttpKernel.prototype.scimThrottle;

HttpKernel.prototype.scimThrottle = function (
	this: HttpKernel,
	...args: Parameters<typeof scimThrottle>
) {
	const middleware = scimThrottle.apply(this, args);

	const [options] = args;

	throttles.set(middleware, {
		maxAttempts: options.maxAttempts,
		decaySeconds: options.decaySeconds,
		namespace: options.namespace,
	});

	return middleware;
};

const route = HttpKernel.prototype.route;

/** Stands in for any service a controller reads while it is constructed. */
// biome-ignore lint/suspicious/noExplicitAny: it stands in for whatever a constructor reads.
const stub: any = new Proxy(function stub() {}, {
	get: (_target, key) => {
		if (key === 'oauthEnabled') {
			return false;
		}

		return key === Symbol.toPrimitive ? () => '' : stub;
	},
	apply: () => stub,
});

/** `Controller.action` for each framework controller action, found by the action's source. */
const actions = new Map<string, string>(
	[AccountApiController, AccountWebController, SingleSignOnController].flatMap((Controller) =>
		Object.entries(new (Controller as new (...args: unknown[]) => object)(stub, stub))
			.filter(([, value]) => typeof value === 'function')
			.map(([name, value]) => [String(value), `${Controller.name}.${name}`] as const),
	),
);

function handlerIdentity(handler: { readonly name?: string; toString(): string }): string {
	return actions.get(String(handler)) ?? (handler.name || 'anonymous');
}

/** Every declared option, with functions and objects that carry behaviour reduced to JSON. */
function describeOptions(options: object): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(options)
			.filter(([, value]) => value !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, value]) => {
				if (key === 'scim') {
					return [key, (value as object[]).map((entry) => throttles.get(entry) ?? 'custom')];
				}

				if (key === 'middleware') {
					return [key, (value as unknown[]).length];
				}

				if (key === 'openApi') {
					return [key, 'declared'];
				}

				if (key === 'policy') {
					const { resource, action } = value as { resource: string; action: string };

					return [key, `${resource}.${action}`];
				}

				return [key, typeof value === 'function' || key === 'request' ? 'set' : value];
			}),
	);
}

HttpKernel.prototype.route = function (
	this: HttpKernel,
	handler: Parameters<typeof route>[0],
	options: Parameters<typeof route>[1] = {},
) {
	// Route metadata is the one channel that reaches the compiled inventory.
	return route.call(this, handler, {
		...options,
		openApi: {
			...options.openApi,
			[PROBE]: { handler: handlerIdentity(handler), options: describeOptions(options) },
		},
	} as typeof options);
} as typeof route;

const app = await generatedApplication(process.cwd());

const { inventory } = await app.inspectRoutes(process.env);

const routes: Record<string, unknown> = {};

for (const entry of inventory) {
	const { [PROBE]: probe, ...openApi } = (entry.openApi ?? {}) as Record<string, unknown>;

	const { handler, options } = (probe ?? {}) as { handler?: string; options?: unknown };

	routes[`${entry.path} ${entry.method}`] = {
		...(handler ? { handler } : {}),
		labels: entry.middleware,
		...(entry.implicitHead ? { implicitHead: true } : {}),
		...(options ? { options } : {}),
		...(entry.credentials ? { credentials: entry.credentials } : {}),
		...(Object.keys(openApi).length ? { openApi } : {}),
	};
}

console.log(`ROUTE_INVENTORY ${JSON.stringify(routes)}`);
process.exit(0);
