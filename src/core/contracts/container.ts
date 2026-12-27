import {
	type AnyServiceToken,
	resolveTokenValue,
	type ServiceResolver,
	type ServiceToken,
	serviceTokenKey,
	serviceTokenName,
} from './token';

/** The values of one lifetime by token, over those of its parent; sealed once all are made. */
class ServiceContainer implements ServiceResolver {
	private readonly values = new Map<symbol, unknown>();
	private sealed = false;

	constructor(private readonly parent?: ServiceContainer) {
		if (parent && !parent.sealed) {
			throw new Error('Service container parent must be sealed.');
		}
	}

	set<T>(token: ServiceToken<T>, value: NoInfer<T>): T {
		if (this.sealed) {
			throw new Error('Service composition is sealed.');
		}

		this.values.set(serviceTokenKey(token), value);

		return value;
	}

	seal(): void {
		this.sealed = true;
	}

	has(token: AnyServiceToken): boolean {
		return this.values.has(serviceTokenKey(token)) || (this.parent?.has(token) ?? false);
	}

	resolve<T>(token: ServiceToken<T>): T {
		const key = serviceTokenKey(token);

		if (this.values.has(key)) {
			return resolveTokenValue(token, this.values.get(key));
		}

		if (this.parent) {
			return this.parent.resolve(token);
		}

		throw new Error(`Service "${serviceTokenName(token)}" is not registered.`);
	}
}

export { ServiceContainer };
