import type { ServiceToken } from '@getstrata/core/contracts/token';

import type { ExecutionContext } from './application';

interface HandlerServiceResolver {
	resolve<T>(token: ServiceToken<T>): T;
}

const executionServices = new WeakMap<ExecutionContext, HandlerServiceResolver['resolve']>();

const frameworkAuthority = new WeakSet<object>();

/** Use the active invocation's graph, including in its post-commit observers. */
function bindExecutionServices(
	execution: ExecutionContext,
	resolve: HandlerServiceResolver['resolve'],
): void {
	if (executionServices.has(execution)) {
		throw new TypeError('An execution already owns its handler services.');
	}

	executionServices.set(execution, resolve);
}

/** These objects may only reach business code through invocation-specific ports. */
function markFrameworkAuthority<T extends object>(value: T): T {
	frameworkAuthority.add(value);

	return value;
}

/**
 * How a job or listener resolves while it runs: from its execution's graph when it has one,
 * from `fallback` otherwise.
 */
function handlerResolve(
	execution: ExecutionContext | undefined,
	fallback?: HandlerServiceResolver,
): HandlerServiceResolver['resolve'] {
	const resolve = execution ? executionServices.get(execution) : fallback?.resolve.bind(fallback);

	return <T>(token: ServiceToken<T>): T => {
		if (resolve === undefined) {
			throw new Error('Handler services require an active application execution.');
		}

		const value = resolve(token);

		if (value !== null && typeof value === 'object' && frameworkAuthority.has(value)) {
			throw new Error(`Service "${token.name}" is only available as a framework capability.`);
		}

		return value;
	};
}

export { bindExecutionServices, handlerResolve, markFrameworkAuthority };
