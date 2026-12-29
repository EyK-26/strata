import type { ResourceSpec } from './application';
import { type AnyServiceToken, assertServiceToken, type ServiceToken } from './token';

type ServiceLifetime = 'application' | 'execution';

const serviceDeclarationType: unique symbol = Symbol('ServiceDeclaration');

interface DeclarationBrand {
	readonly [serviceDeclarationType]: object;
}

type DependencyValues<D extends readonly AnyServiceToken[]> = {
	[K in keyof D]: D[K] extends ServiceToken<infer T> ? T : never;
};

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
	/** None when omitted. */
	readonly dependencies?: D;
	/** Async initialization yields T; PromiseLike<T> is not itself a service payload. */
	readonly create: (...dependencies: DependencyValues<D>) => NoInfer<T> | Promise<NoInfer<T>>;
}

interface FactoryServiceDeclaration extends DeclarationBrand {
	readonly kind: 'factory';
	readonly token: AnyServiceToken;
	/** The database makes its sessions once for each execution; every other service is made once. */
	readonly lifetime: ServiceLifetime;
	readonly dependencies: readonly AnyServiceToken[];
	/** Erased assembly signature; callers use the typed service helper. */
	readonly create: (...dependencies: never[]) => unknown;
}

interface ResourceServiceOptions<T, D extends readonly AnyServiceToken[]> {
	/** None when omitted. */
	readonly dependencies?: D;
	/** Assemble a resource-free descriptor; acquisition belongs in ResourceSpec.open. */
	readonly create: (...dependencies: DependencyValues<D>) => ResourceSpec<NoInfer<T>>;
}

interface ResourceServiceDeclaration extends DeclarationBrand {
	readonly kind: 'resource';
	readonly token: AnyServiceToken;
	readonly dependencies: readonly AnyServiceToken[];
	/** Erased assembly signature; callers use the typed resourceService helper. */
	readonly create: (...dependencies: never[]) => unknown;
}

interface ValueServiceDeclaration extends DeclarationBrand {
	readonly kind: 'value';
	readonly token: AnyServiceToken;
	/** Caller-owned service values are neither copied nor deep-frozen. */
	readonly value: unknown;
}

type ServiceDeclaration =
	FactoryServiceDeclaration | ResourceServiceDeclaration | ValueServiceDeclaration;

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

/** The frozen dependency tuple of a declaration, checked together with its factory. */
function declaredDependencies(options: {
	readonly dependencies?: readonly AnyServiceToken[];
	readonly create: unknown;
}): readonly AnyServiceToken[] {
	const { dependencies = [], create } = options;

	if (!Array.isArray(dependencies) || typeof create !== 'function') {
		throw new TypeError('Services must declare a dependency tuple and factory.');
	}

	for (const dependency of dependencies) {
		assertServiceToken(dependency);
	}

	return Object.freeze([...dependencies]);
}

/** A service made once, when the application starts. */
function service<T, const D extends readonly AnyServiceToken[] = readonly []>(
	token: ServiceToken<T> & NonPromisePayload<T>,
	options: ServiceOptions<T, D>,
): FactoryServiceDeclaration {
	assertServiceToken(token);

	return declaration({
		kind: 'factory',
		token,
		lifetime: 'application',
		dependencies: declaredDependencies(options),
		create: options.create,
	});
}

/** Internal: a service made again for each execution, before its body runs. */
function executionService<T, const D extends readonly AnyServiceToken[] = readonly []>(
	token: ServiceToken<T> & NonPromisePayload<T>,
	options: ServiceOptions<T, D>,
): FactoryServiceDeclaration {
	return declaration({ ...service(token, options), lifetime: 'execution' });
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
		value,
	});
}

function resourceService<T, const D extends readonly AnyServiceToken[] = readonly []>(
	token: ServiceToken<T> & NonPromisePayload<T>,
	options: ResourceServiceOptions<T, D>,
): ResourceServiceDeclaration {
	assertServiceToken(token);

	return declaration({
		kind: 'resource',
		token,
		dependencies: declaredDependencies(options),
		create: options.create,
	});
}

export type {
	DependencyValues,
	FactoryServiceDeclaration,
	NonPromisePayload,
	ResourceServiceDeclaration,
	ResourceServiceOptions,
	ServiceDeclaration,
	ServiceLifetime,
	ServiceOptions,
	ValueServiceDeclaration,
};
export {
	assertServicePayload,
	executionService,
	isServiceDeclaration,
	resourceService,
	service,
	valueService,
};
