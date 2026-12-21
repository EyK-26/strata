import {
	type AnyServiceToken,
	assertServiceToken,
	eraseServiceToken,
	type ServiceToken,
} from '@getstrata/core/contracts/token';

import type { ExecutionContext, ResourceSpec } from './application';

type ServiceLifetime = 'application' | 'execution';

const serviceDeclarationType: unique symbol = Symbol('ServiceDeclaration');

interface DeclarationBrand {
	readonly [serviceDeclarationType]: object;
}

type DependencyValues<D extends readonly AnyServiceToken[]> = {
	[K in keyof D]: D[K] extends ServiceToken<infer T> ? T : never;
};

type HandlerDependencies = Readonly<Record<string, AnyServiceToken>>;

type HandlerServices<D extends HandlerDependencies> = {
	readonly [K in keyof D]: D[K] extends ServiceToken<infer T> ? T : never;
};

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

type CallableThenPayload<T> = T extends unknown
	? 'then' extends keyof T
		? [Extract<T['then'], (...args: never[]) => unknown>] extends [never]
			? never
			: T
		: never
	: never;

type NonPromisePayload<T> = unknown extends T
	? unknown
	: [Extract<T, PromiseLike<unknown>> | CallableThenPayload<T>] extends [never]
		? unknown
		: never;

interface ServiceOptions<T, D extends readonly AnyServiceToken[]> {
	readonly lifetime: ServiceLifetime;
	readonly dependencies: D;
	/** Async initialization yields T; PromiseLike<T> is not itself a service payload. */
	readonly create: (...dependencies: DependencyValues<D>) => NoInfer<T> | Promise<NoInfer<T>>;
}

interface FactoryServiceDeclaration extends DeclarationBrand {
	readonly kind: 'factory';
	readonly token: AnyServiceToken;
	readonly lifetime: ServiceLifetime;
	readonly dependencies: readonly AnyServiceToken[];
	/** Erased assembly signature; callers use the typed service helper. */
	readonly create: (...dependencies: never[]) => unknown;
}

interface ResourceServiceOptions<T, D extends readonly AnyServiceToken[]> {
	readonly lifetime: ServiceLifetime;
	readonly dependencies: D;
	/** Assemble a resource-free descriptor; acquisition belongs in ResourceSpec.open. */
	readonly create: (...dependencies: DependencyValues<D>) => ResourceSpec<NoInfer<T>>;
}

interface ResourceServiceDeclaration extends DeclarationBrand {
	readonly kind: 'resource';
	readonly token: AnyServiceToken;
	readonly lifetime: ServiceLifetime;
	readonly dependencies: readonly AnyServiceToken[];
	/** Erased assembly signature; callers use the typed resourceService helper. */
	readonly create: (...dependencies: never[]) => unknown;
}

interface ValueServiceDeclaration extends DeclarationBrand {
	readonly kind: 'value';
	readonly token: AnyServiceToken;
	readonly lifetime: 'application';
	/** Caller-owned service values are neither copied nor deep-frozen. */
	readonly value: unknown;
}

interface AliasServiceDeclaration extends DeclarationBrand {
	readonly kind: 'alias';
	readonly token: AnyServiceToken;
	readonly target: AnyServiceToken;
}

type ServiceDeclaration =
	| FactoryServiceDeclaration
	| ResourceServiceDeclaration
	| ValueServiceDeclaration
	| AliasServiceDeclaration;

/** Authenticate original helper output; copied/spread fields cannot forge this identity. */
function isServiceDeclaration(value: unknown): value is ServiceDeclaration {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const brand = Object.getOwnPropertyDescriptor(value, serviceDeclarationType);

	return Object.isFrozen(value) && brand !== undefined && 'value' in brand && brand.value === value;
}

function declaration<T extends object>(value: T): Readonly<T> & DeclarationBrand {
	// The placeholder is replaced below by a non-enumerable, read-only self-reference.
	const branded = { ...value, [serviceDeclarationType]: value };

	Object.defineProperty(branded, serviceDeclarationType, {
		value: branded,
		enumerable: false,
		writable: false,
		configurable: false,
	});

	return Object.freeze(branded);
}

/** PromiseLike payloads are not values; inspect descriptors without invoking then getters. */
function assertServicePayload(value: unknown): void {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return;
	}

	let current: object | null = value;

	const visited = new Set<object>();

	while (current !== null) {
		if (visited.has(current)) {
			throw new TypeError('Unsupported service payload prototype shape.');
		}

		visited.add(current);
		const then = Object.getOwnPropertyDescriptor(current, 'then');

		if (then) {
			if (!('value' in then) || typeof then.value === 'function') {
				throw new TypeError('PromiseLike service payloads are unsupported.');
			}

			return;
		}

		current = Object.getPrototypeOf(current);
	}
}

function service<T, const D extends readonly AnyServiceToken[]>(
	token: ServiceToken<T> & NonPromisePayload<T>,
	options: ServiceOptions<T, D>,
): FactoryServiceDeclaration {
	assertServiceToken(token);

	if (options.lifetime !== 'application' && options.lifetime !== 'execution') {
		throw new TypeError('Unsupported service lifetime declaration.');
	}

	if (!Array.isArray(options.dependencies) || typeof options.create !== 'function') {
		throw new TypeError('Services must declare a dependency tuple and factory.');
	}

	for (const dependency of options.dependencies) {
		assertServiceToken(dependency);
	}

	return declaration({
		kind: 'factory',
		token,
		lifetime: options.lifetime,
		dependencies: Object.freeze([...options.dependencies]),
		create: options.create,
	});
}

function valueService<T>(
	token: ServiceToken<T> & NonPromisePayload<T>,
	value: NoInfer<T>,
): ValueServiceDeclaration {
	assertServiceToken(token);
	assertServicePayload(value);

	return declaration({
		kind: 'value',
		token,
		lifetime: 'application',
		value,
	});
}

function resourceService<T, const D extends readonly AnyServiceToken[]>(
	token: ServiceToken<T> & NonPromisePayload<T>,
	options: ResourceServiceOptions<T, D>,
): ResourceServiceDeclaration {
	assertServiceToken(token);

	if (options.lifetime !== 'application' && options.lifetime !== 'execution') {
		throw new TypeError('Unsupported resource service lifetime declaration.');
	}

	if (!Array.isArray(options.dependencies) || typeof options.create !== 'function') {
		throw new TypeError('Resource services must declare a dependency tuple and factory.');
	}

	for (const dependency of options.dependencies) {
		assertServiceToken(dependency);
	}

	return declaration({
		kind: 'resource',
		token,
		lifetime: options.lifetime,
		dependencies: Object.freeze([...options.dependencies]),
		create: options.create,
	});
}

function aliasService<T>(
	aliasToken: ServiceToken<T> & NonPromisePayload<T>,
	targetToken: ServiceToken<NoInfer<T>>,
): AliasServiceDeclaration {
	assertServiceToken(aliasToken);
	assertServiceToken(targetToken);

	return declaration({
		kind: 'alias',
		token: aliasToken,
		target: targetToken,
	});
}

export type {
	AliasServiceDeclaration,
	DependencyValues,
	FactoryServiceDeclaration,
	HandlerDependencies,
	HandlerServices,
	NonPromisePayload,
	ResourceServiceDeclaration,
	ResourceServiceOptions,
	ServiceDeclaration,
	ServiceLifetime,
	ServiceOptions,
	ValueServiceDeclaration,
};
export {
	aliasService,
	assertServicePayload,
	bindExecutionServices,
	compileHandlerDependencies,
	isServiceDeclaration,
	markFrameworkAuthority,
	resourceService,
	service,
	valueService,
};
