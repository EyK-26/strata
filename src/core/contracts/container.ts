import { assertServicePayload } from '@getstrata/core/contracts/services';
import {
	type AnyServiceToken,
	createServiceToken,
	resolveTokenValue,
	type ServiceToken,
	serviceTokenKey,
	serviceTokenName,
} from '@getstrata/core/contracts/token';

type ServiceKey = AnyServiceToken;

type Key = symbol;

type ServiceFactory<T> = (container: ServiceContainer) => T;

interface ServiceContainerLike {
	has(key: ServiceKey): boolean;
	resolve<T>(key: ServiceToken<T>): T;
}

function identity(key: ServiceKey): Key {
	return serviceTokenKey(key);
}

function display(key: ServiceKey): string {
	return serviceTokenName(key);
}

/** One engine for cached values, factories, aliases and eager initialization. */
class ServiceContainer implements ServiceContainerLike {
	private readonly services = new Map<Key, unknown>();
	private singletonFactories?: Map<Key, ServiceFactory<unknown>>;
	private bindings?: Map<Key, ServiceFactory<unknown>>;
	private aliases?: Map<Key, ServiceKey>;
	private initializations?: Map<Key, Promise<unknown>>;
	private resolutionPath?: ServiceKey[];
	private sealed = false;

	constructor(private readonly parent?: ServiceContainer) {
		if (parent && !parent.sealed) {
			throw new Error('Service container parent must be sealed.');
		}
	}

	private mutable(): void {
		if (this.sealed) {
			throw new Error('Service composition is sealed.');
		}
	}

	private clearDefinition(key: Key): void {
		this.services.delete(key);
		this.singletonFactories?.delete(key);
		this.bindings?.delete(key);
		this.aliases?.delete(key);
		this.initializations?.delete(key);
	}

	set<T>(key: ServiceToken<T>, value: NoInfer<T>): T;
	set<T>(key: ServiceKey, value: T): T {
		this.mutable();
		const id = identity(key);

		this.clearDefinition(id);
		this.services.set(id, value);

		return value;
	}

	singleton<T>(key: ServiceToken<T>, factory: ServiceFactory<NoInfer<T>>): void;
	singleton<T>(key: ServiceKey, factory: ServiceFactory<T>): void {
		this.mutable();
		const id = identity(key);

		this.clearDefinition(id);
		this.singletonFactories ??= new Map();
		this.singletonFactories.set(id, factory);
	}

	bind<T>(key: ServiceToken<T>, factory: ServiceFactory<NoInfer<T>>): void;
	bind<T>(key: ServiceKey, factory: ServiceFactory<T>): void {
		this.mutable();
		const id = identity(key);

		this.clearDefinition(id);
		this.bindings ??= new Map();
		this.bindings.set(id, factory);
	}

	/** Assembly-only: graph.start uses this engine's sole in-flight slot and value cache. */
	initialize<T>(
		key: ServiceToken<T>,
		factory: () => T | Promise<T>,
		signal: AbortSignal,
		checkpoint?: () => void,
	): Promise<T> {
		const id = identity(key);

		const existing = this.initializations?.get(id);

		if (existing) {
			// Same erasure as resolveTokenValue; the shared promise identity must be preserved.
			return existing as Promise<T>;
		}

		this.mutable();
		const initializing = Promise.resolve()
			.then(() => {
				checkpoint?.();

				if (signal.aborted) {
					throw signal.reason;
				}

				return factory();
			})
			.then((value) => {
				checkpoint?.();

				if (signal.aborted) {
					throw signal.reason;
				}

				// Share the declaration validator; never freeze arbitrary service instances.
				assertServicePayload(value);
				// Payload reflection may cancel initialization or cross its execution deadline.
				checkpoint?.();

				if (signal.aborted) {
					throw signal.reason;
				}

				this.services.set(id, value);

				return value;
			});

		this.initializations ??= new Map();
		this.initializations.set(id, initializing);
		void initializing.catch(() => {});

		return initializing;
	}

	alias<T>(key: ServiceToken<T>, target: ServiceToken<NoInfer<T>>): void;
	alias(key: AnyServiceToken, target: AnyServiceToken): void {
		this.mutable();
		const id = identity(key);

		identity(target);
		this.clearDefinition(id);
		this.aliases ??= new Map();
		this.aliases.set(id, target);
	}

	seal(): void {
		this.sealed = true;
	}

	get<T>(key: ServiceToken<T>): T {
		return resolveTokenValue(key, this.lookup(key, identity(key)));
	}

	/** Untyped resolution over the heterogeneous maps; get() is the single typed read. */
	private lookup(key: ServiceKey, id: Key): unknown {
		if (this.services.has(id)) {
			return this.services.get(id);
		}

		const target = this.aliases?.get(id);

		if (target !== undefined) {
			return this.resolveFactory(key, () => this.lookup(target, identity(target)));
		}

		const singletonFactory = this.singletonFactories?.get(id);

		if (singletonFactory) {
			const value = this.resolveFactory(key, singletonFactory);

			this.services.set(id, value);

			return value;
		}

		const binding = this.bindings?.get(id);

		if (binding) {
			return this.resolveFactory(key, binding);
		}

		if (this.parent) {
			return this.parent.lookup(key, id);
		}

		throw new Error(`Service "${display(key)}" is not registered.`);
	}

	private resolveFactory<T>(key: ServiceKey, factory: ServiceFactory<T>): T {
		this.resolutionPath ??= [];
		const path = this.resolutionPath;

		if (path.some((entry) => identity(entry) === identity(key))) {
			throw new Error(`Circular service dependency: ${[...path, key].map(display).join(' -> ')}.`);
		}

		path.push(key);
		try {
			return factory(this);
		} finally {
			path.pop();
		}
	}

	resolve<T>(key: ServiceToken<T>): T {
		return this.get(key);
	}

	make<T>(key: ServiceToken<T>): T {
		return this.resolve(key);
	}

	instance<T>(key: ServiceToken<T>, value: NoInfer<T>): T {
		return this.set(key, value);
	}

	has(key: ServiceKey): boolean {
		const id = identity(key);

		return (
			this.services.has(id) ||
			this.singletonFactories?.has(id) ||
			this.bindings?.has(id) ||
			this.aliases?.has(id) ||
			(this.parent?.has(key) ?? false)
		);
	}
}

/**
 * Read-only application services that a composition root binds once its container exists.
 * Jobs and durable listeners receive `services`: before `attach`, `has` answers false and
 * `resolve` throws `unavailable`. A view is attached to one container only.
 */
function createDeferredServices(unavailable: string): Readonly<{
	services: ServiceContainerLike;
	attach(container: ServiceContainerLike): void;
}> {
	let bound: ServiceContainerLike | undefined;

	const services: ServiceContainerLike = Object.freeze({
		has: (key: ServiceKey) => bound?.has(key) ?? false,
		resolve<T>(key: ServiceToken<T>): T {
			if (!bound) {
				throw new Error(unavailable);
			}

			return bound.resolve(key);
		},
	});

	return Object.freeze({
		services,
		attach(container: ServiceContainerLike) {
			if (bound) {
				throw new Error('These services are already attached to an application container.');
			}

			bound = container;
		},
	});
}

interface ConfigStoreLike {
	get<T>(key: string): T | undefined;
	getRequired<T>(key: string): T;
	has(key: string): boolean;
}

/** Legacy mutable configuration; target applications inject validated immutable settings. */
class ConfigStore implements ConfigStoreLike {
	private readonly values = new Map<string, unknown>();

	set<T>(key: string, value: T): T {
		this.values.set(key, value);

		return value;
	}

	get<T>(key: string): T | undefined {
		return this.values.get(key) as T | undefined;
	}

	getRequired<T>(key: string): T {
		if (!this.values.has(key)) {
			throw new Error(`Config key "${key}" is not defined.`);
		}

		return this.values.get(key) as T;
	}

	has(key: string): boolean {
		return this.values.has(key);
	}
}

export type { ConfigStoreLike, ServiceContainerLike, ServiceFactory, ServiceToken };
export { ConfigStore, createDeferredServices, createServiceToken, ServiceContainer };
