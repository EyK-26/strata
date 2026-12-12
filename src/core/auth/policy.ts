/** Every policy decision is awaited, including synchronous policies. */
type PolicyDecision = boolean | Promise<boolean>;

abstract class Policy {
	view(_user?: unknown, _resource?: unknown): PolicyDecision {
		return false;
	}

	create(_user?: unknown): PolicyDecision {
		return false;
	}

	update(_user?: unknown, _resource?: unknown): PolicyDecision {
		return false;
	}

	delete(_user?: unknown, _resource?: unknown): PolicyDecision {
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

export type { PolicyAction, PolicyAuthorizer, PolicyDecision, PolicyGateOptions, PolicyRegistry };
export { definePolicies, Policy, PolicyDeniedError, PolicyGate, policyResource };
