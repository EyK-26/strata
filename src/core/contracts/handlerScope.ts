import {
	type AnyServiceToken,
	assertServiceToken,
	eraseServiceToken,
	type ServiceToken,
} from '@getstrata/core/contracts/token';

import type { ExecutionContext } from './application';
import type { HandlerDependencies, HandlerServices } from './services';

interface HandlerServiceResolver {
	resolve<T>(token: ServiceToken<T>): T;
}

interface CompiledHandlerDependencies<T> {
	readonly tokens: readonly AnyServiceToken[];
	readonly fromValues: (values: readonly unknown[]) => T;
	readonly resolve: (
		execution: ExecutionContext | undefined,
		fallback?: HandlerServiceResolver,
	) => T;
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

function compileHandlerDependencies<const D extends HandlerDependencies>(
	dependencies: D,
): CompiledHandlerDependencies<HandlerServices<D>>;

function compileHandlerDependencies(
	dependencies: HandlerDependencies,
): CompiledHandlerDependencies<Readonly<Record<string, unknown>>> {
	if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
		throw new TypeError('Handler dependencies must be a named record of service tokens.');
	}

	const entries = Reflect.ownKeys(dependencies).map((key): readonly [string, AnyServiceToken] => {
		const field = Object.getOwnPropertyDescriptor(dependencies, key);

		if (typeof key !== 'string' || !field || !('value' in field)) {
			throw new TypeError('Handler dependencies require named data fields.');
		}

		assertServiceToken(field.value);

		return [key, field.value];
	});

	const bind = (read: (token: AnyServiceToken, index: number) => unknown) => {
		const values = entries.map(([name, token], index) => {
			const value = read(token, index);

			if (value !== null && typeof value === 'object' && frameworkAuthority.has(value)) {
				throw new Error(`Service "${token.name}" is only available as a framework capability.`);
			}

			return [name, value] as const;
		});

		// Each key receives exactly the payload of its declared token, including aliases.
		return Object.freeze(Object.fromEntries<unknown>(values));
	};

	return Object.freeze({
		tokens: Object.freeze(entries.map(([, token]) => token)),
		fromValues: (values: readonly unknown[]) => bind((_, index) => values[index]),
		resolve: (execution: ExecutionContext | undefined, fallback?: HandlerServiceResolver) => {
			const resolve = execution
				? executionServices.get(execution)
				: fallback?.resolve.bind(fallback);

			return bind((token) => {
				if (resolve === undefined) {
					throw new Error('Handler services require an active application execution.');
				}

				return resolve(eraseServiceToken(token));
			});
		},
	});
}

export { bindExecutionServices, compileHandlerDependencies, markFrameworkAuthority };
