/** Every policy decision is awaited, including synchronous policies. */
type PolicyDecision = boolean | Promise<boolean>;

/**
 * Deny-by-default resource decisions. `viewAny` and `create` decide before a record exists
 * (collection and creation routes); `view`, `update` and `delete` decide for one loaded record.
 */
abstract class Policy<TUser = unknown, TResource = unknown> {
	viewAny(_user?: TUser): PolicyDecision {
		return false;
	}

	view(_user: TUser, _resource: TResource): PolicyDecision {
		return false;
	}

	create(_user?: TUser): PolicyDecision {
		return false;
	}

	update(_user: TUser, _resource: TResource): PolicyDecision {
		return false;
	}

	delete(_user: TUser, _resource: TResource): PolicyDecision {
		return false;
	}
}

/** Domain denial; transport adapters decide how to present it. */
class PolicyDeniedError extends Error {
	constructor() {
		super('Forbidden');
		this.name = 'PolicyDeniedError';
	}
}

type PolicyAction<T> = {
	[K in keyof T]: T[K] extends (...args: never[]) => PolicyDecision ? K : never;
}[keyof T] &
	string;

type PolicyArguments<T> = T extends (...args: infer Args) => PolicyDecision ? Args : never;

/** Actions decided from the user alone, so a route can check them before loading a record. */
type RoutePolicyAction<T> = {
	[K in PolicyAction<T>]: T[K] extends (user: never) => PolicyDecision ? K : never;
}[PolicyAction<T>];

// Module-owned: this canonical subpath is the one copy, as it is for the Policy class.
const ROUTE_POLICY: unique symbol = Symbol('strata.routePolicy');

/** A route policy check built by `routePolicy`, against the application's own policy map. */
interface CheckedRoutePolicy {
	readonly resource: string;
	readonly action: string;
	readonly [ROUTE_POLICY]: true;
}

/**
 * The `policy` option of a route. A literal names one of the base record-less actions
 * (`viewAny`, `create`); `routePolicy()` admits an application's own record-less actions.
 */
type RoutePolicy =
	{ readonly resource: string; readonly action: RoutePolicyAction<Policy> } | CheckedRoutePolicy;

const BLOCKED_POLICY_ACTIONS = new Set([
	...Object.getOwnPropertyNames(Object.prototype),
	'__proto__',
]);

interface PolicyGateOptions {
	readonly onUnknownResource?: (resource: string) => void;
}

/** Retain application-local resource keys without a process-wide type registry. */
function definePolicies<const Policies extends Record<string, Policy>>(
	policies: Policies,
): Readonly<Policies> {
	return Object.freeze({ ...policies });
}

function policyResource<
	Policies extends Record<string, Policy>,
	Resource extends keyof Policies & string,
>(policies: Policies, resource: Resource): Resource {
	if (!Object.hasOwn(policies, resource)) {
		throw new TypeError(`Unknown policy resource ${JSON.stringify(resource)}.`);
	}

	return resource;
}

/** Check a route's record-less policy action against the application's policy map. */
function routePolicy<
	Policies extends { [K in keyof Policies]: Policy },
	Resource extends keyof Policies & string,
	Action extends RoutePolicyAction<Policies[Resource]>,
>(policies: Policies, resource: Resource, action: Action): CheckedRoutePolicy {
	if (!Object.hasOwn(policies, resource)) {
		throw new TypeError(`Unknown policy resource ${JSON.stringify(resource)}.`);
	}

	const policy: unknown = Reflect.get(policies, resource);

	if (
		typeof action !== 'string' ||
		BLOCKED_POLICY_ACTIONS.has(action) ||
		typeof policy !== 'object' ||
		policy === null ||
		typeof Reflect.get(policy, action) !== 'function'
	) {
		throw new TypeError(
			`Unknown policy action ${JSON.stringify(String(action))} for ${JSON.stringify(resource)}.`,
		);
	}

	return Object.freeze({ resource, action, [ROUTE_POLICY]: true as const });
}

function isCheckedRoutePolicy(policy: RoutePolicy): policy is CheckedRoutePolicy {
	return Object.hasOwn(policy, ROUTE_POLICY);
}

/** Supply a policy map type (or constructor map) for typed custom actions and arguments. */
class PolicyGate<Policies extends { [K in keyof Policies]: Policy } = Record<string, Policy>> {
	private readonly policies = new Map<string, Policy>();

	constructor(policies?: undefined, options?: PolicyGateOptions);
	constructor(policies?: Policies, options?: PolicyGateOptions);
	constructor(
		policies?: Policies,
		private readonly options: PolicyGateOptions = {},
	) {
		if (policies) {
			for (const [resource, policy] of Object.entries<Policy>(policies)) {
				this.policies.set(resource, policy);
			}
		}
	}

	register<Resource extends keyof Policies & string>(
		resource: Resource,
		policy: Policies[Resource],
	): void {
		this.policies.set(resource, policy);
	}

	async allows<
		Resource extends keyof Policies & string,
		Action extends PolicyAction<Policies[Resource]>,
	>(
		resource: Resource,
		action: Action,
		user: PolicyArguments<Policies[Resource][Action]>[0],
		...model: PolicyArguments<Policies[Resource][Action]> extends [unknown?, ...infer Rest]
			? Rest
			: never
	): Promise<boolean> {
		const policy = this.policies.get(resource);

		if (!policy) {
			this.options.onUnknownResource?.(resource);

			return false;
		}

		if (typeof action !== 'string' || BLOCKED_POLICY_ACTIONS.has(action) || !(action in policy)) {
			return false;
		}

		const handler: unknown = Reflect.get(policy, action);

		if (typeof handler !== 'function') {
			return false;
		}

		// Preserve the policy receiver (including private fields). Rejections propagate
		// to the caller as operational errors; only an exact true grants access.
		return (await handler.call(policy, user, ...model)) === true;
	}

	async authorize<
		Resource extends keyof Policies & string,
		Action extends PolicyAction<Policies[Resource]>,
	>(
		resource: Resource,
		action: Action,
		user: PolicyArguments<Policies[Resource][Action]>[0],
		...model: PolicyArguments<Policies[Resource][Action]> extends [unknown?, ...infer Rest]
			? Rest
			: never
	): Promise<void> {
		if (!(await this.allows(resource, action, user, ...model))) {
			throw new PolicyDeniedError();
		}
	}
}

/** Consumer decisions and composition registration are separate capabilities. */
type PolicyAuthorizer = Pick<PolicyGate, 'allows' | 'authorize'>;

type PolicyRegistry = Pick<PolicyGate, 'register'>;

export type {
	CheckedRoutePolicy,
	PolicyAction,
	PolicyAuthorizer,
	PolicyDecision,
	PolicyGateOptions,
	PolicyRegistry,
	RoutePolicy,
	RoutePolicyAction,
};
export {
	definePolicies,
	isCheckedRoutePolicy,
	Policy,
	PolicyDeniedError,
	PolicyGate,
	policyResource,
	routePolicy,
};
