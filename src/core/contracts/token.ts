const serviceTokenIdentity: unique symbol = Symbol('ServiceToken.identity');

declare const serviceTokenType: unique symbol;

const issuedTokens = new WeakSet<object>();

/** Erased identity shared by heterogeneous tokens without weakening their value invariance. */
interface AnyServiceToken {
	readonly name: string;
	readonly [serviceTokenIdentity]: symbol;
}

/** Opaque application service identity. The function property makes T invariant. */
type ServiceToken<T> = AnyServiceToken & {
	readonly [serviceTokenType]: (value: T) => T;
};

/**
 * The phantom T has no runtime representation, so attaching it to an identity record is a
 * compile-time assertion only. Kept private: createServiceToken and eraseServiceToken are the
 * only ways to obtain a typed token.
 */
function brandServiceToken<T>(token: AnyServiceToken): ServiceToken<T> {
	return token as ServiceToken<T>;
}

function createServiceToken<T>(name: string): ServiceToken<T> {
	if (typeof name !== 'string' || !name.trim()) {
		throw new TypeError('Service token name must be a nonempty string.');
	}

	const token = Object.freeze({ name, [serviceTokenIdentity]: Symbol(name) });

	issuedTokens.add(token);

	return brandServiceToken<T>(token);
}

/**
 * View a heterogeneous token as one whose payload is `unknown`. Assembly code that only moves
 * values between declarations and the container (never inspecting them) uses this; the typed
 * declaration helpers already related each token to its payload when the declaration was made.
 */
function eraseServiceToken(token: AnyServiceToken): ServiceToken<unknown> {
	return brandServiceToken<unknown>(token);
}

/**
 * The one erasure point of token-keyed storage: heterogeneous registries keep payloads as
 * `unknown` under a token's identity, and reading one back as T cannot be checked at runtime
 * because T is phantom. Every write path takes a `ServiceToken<T>` with a `NoInfer<T>` payload,
 * which is what makes this read sound.
 */
function resolveTokenValue<T>(token: ServiceToken<T>, value: unknown): T {
	void token;

	return value as T;
}

/** Shape validation is not a security boundary against arbitrary casts or reflective code. */
function isServiceToken(value: unknown): value is AnyServiceToken {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	// Tokens issued here are already frozen and validated. Preserve shape validation for
	// every other value, including proxies, without retaining issued tokens after use.
	if (issuedTokens.has(value)) {
		return true;
	}

	try {
		if (Object.getPrototypeOf(value) !== Object.prototype || !Object.isFrozen(value)) {
			return false;
		}

		const name = Object.getOwnPropertyDescriptor(value, 'name');

		const identity = Object.getOwnPropertyDescriptor(value, serviceTokenIdentity);

		return (
			name !== undefined &&
			'value' in name &&
			typeof name.value === 'string' &&
			name.value.trim().length > 0 &&
			identity !== undefined &&
			'value' in identity &&
			typeof identity.value === 'symbol'
		);
	} catch {
		return false;
	}
}

function assertServiceToken(value: unknown): asserts value is AnyServiceToken {
	if (!isServiceToken(value)) {
		throw new TypeError('Expected an opaque service token.');
	}
}

function serviceTokenKey(token: AnyServiceToken): symbol {
	assertServiceToken(token);

	return token[serviceTokenIdentity];
}

function serviceTokenName(token: AnyServiceToken): string {
	assertServiceToken(token);

	return token.name;
}

/** Reads services by token, as jobs, listeners and handlers receive them. */
interface ServiceResolver {
	has(key: AnyServiceToken): boolean;
	resolve<T>(key: ServiceToken<T>): T;
}

/**
 * Read-only application services that a composition root binds once its container exists.
 * Jobs and durable listeners receive `services`: before `attach`, `has` answers false and
 * `resolve` throws `unavailable`. A view is attached to one container only.
 */
function createDeferredServices(unavailable: string): Readonly<{
	services: ServiceResolver;
	attach(container: ServiceResolver): void;
}> {
	let bound: ServiceResolver | undefined;

	const services: ServiceResolver = Object.freeze({
		has: (key: AnyServiceToken) => bound?.has(key) ?? false,
		resolve<T>(key: ServiceToken<T>): T {
			if (!bound) {
				throw new Error(unavailable);
			}

			return bound.resolve(key);
		},
	});

	return Object.freeze({
		services,
		attach(container: ServiceResolver) {
			if (bound) {
				throw new Error('These services are already attached to an application container.');
			}

			bound = container;
		},
	});
}

export type { AnyServiceToken, ServiceToken };
export {
	assertServiceToken,
	createServiceToken,
	eraseServiceToken,
	isServiceToken,
	resolveTokenValue,
	serviceTokenKey,
	serviceTokenName,
};
export type { ServiceResolver };
export { createDeferredServices };
