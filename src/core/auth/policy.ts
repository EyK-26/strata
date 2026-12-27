import { kebabCase, pluralize } from '../database/inflection';

import { withheldMessage } from './withheldRole';

/** Every policy decision is awaited, including synchronous policies. */
type PolicyDecision = boolean | Promise<boolean>;

/**
 * Deny-by-default resource decisions. `viewAny` and `create` decide before a record exists
 * (collection and creation routes); `view`, `update` and `delete` decide for one loaded record.
 * The resource a subclass decides for is its `static resource`, else the plural of its name
 * without the `Policy` suffix, in kebab case: `AuditLogPolicy` decides for "audit-logs".
 */
abstract class Policy<TUser = unknown, TResource = unknown> {
	viewAny(_user?: TUser): PolicyDecision {
		return false;
	}

	view(_user: TUser, _resource: TResource, _context?: unknown): PolicyDecision {
		return false;
	}

	create(_user?: TUser): PolicyDecision {
		return false;
	}

	update(_user: TUser, _resource: TResource, _context?: unknown): PolicyDecision {
		return false;
	}

	delete(_user: TUser, _resource: TResource, _context?: unknown): PolicyDecision {
		return false;
	}
}

/** A policy as an application declares it: constructed without arguments. */
type PolicyClass<Instance extends Policy = Policy> = (new () => Instance) & {
	readonly resource?: string;
};

function isPolicyClass(value: unknown): value is PolicyClass {
	return typeof value === 'function' && value.prototype instanceof Policy;
}

/** The name a policy class is registered and asked for under. */
function policyResourceName(policy: PolicyClass): string {
	const declared: unknown = policy.resource;

	const name = declared ?? pluralize(kebabCase(policy.name.replace(/Policy$/, '')));

	if (typeof name !== 'string' || !name.trim()) {
		throw new TypeError(
			`Policy class ${policy.name || '(anonymous)'} names no resource: give it a name ending in "Policy" or a static resource.`,
		);
	}

	return name;
}

/** Domain denial; transport adapters decide how to present it. */
class PolicyDeniedError extends Error {
	/** Set when the refused user holds a role they cannot use yet: what the response says. */
	readonly withheld: string | undefined;

	constructor(user?: unknown) {
		super('Forbidden');
		this.name = 'PolicyDeniedError';
		this.withheld = withheldMessage(user);
	}
}

/** The base actions that decide for one loaded record, and those that decide before there is one. */
const RECORD_POLICY_ACTIONS: ReadonlySet<string> = new Set(['view', 'update', 'delete']);

const COLLECTION_POLICY_ACTIONS: ReadonlySet<string> = new Set(['viewAny', 'create']);

type PolicyAction<T> = {
	[K in keyof T]: T[K] extends (...args: never[]) => PolicyDecision ? K : never;
}[keyof T] &
	string;

type PolicyArguments<T> = T extends (...args: infer Args) => PolicyDecision ? Args : never;

/**
 * The `policy` option of a route: any method of the registered policy. `viewAny` and `create`
 * decide without a record, `view`, `update` and `delete` for the one a route binds.
 */
type RoutePolicy = { readonly resource: string; readonly action: string };

const BLOCKED_POLICY_ACTIONS = new Set([
	...Object.getOwnPropertyNames(Object.prototype),
	'__proto__',
]);

interface PolicyGateOptions {
	readonly onUnknownResource?: (resource: string) => void;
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

	/**
	 * Why no decision about `action` on `resource` can be made, or `undefined` if one can.
	 * `withoutRecord` says that the check loads none for the method to decide about.
	 */
	problem(resource: string, action: string, withoutRecord = false): string | undefined {
		const policy = this.policies.get(resource);

		if (!policy) {
			const registered = [...this.policies.keys()].sort().join('", "');

			return `No policy is registered as "${resource}"${registered ? ` (registered: "${registered}")` : ''}: put one in src/policies or in a module's policies. A policy class is registered under its static resource, else the plural of its name without "Policy".`;
		}

		const method: unknown = BLOCKED_POLICY_ACTIONS.has(action)
			? undefined
			: Reflect.get(policy, action);

		if (typeof method !== 'function') {
			return `Policy class ${policy.constructor.name} ("${resource}") has no method "${action}".`;
		}

		// A second parameter is the record; `viewAny` and `create` decide without one.
		return withoutRecord && !COLLECTION_POLICY_ACTIONS.has(action) && method.length > 1
			? `the "${action}" policy action decides for one record, and this route binds none: declare "model", or put "/:id" into the path of a resource's own route.`
			: undefined;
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
		return this.check(resource, action, [user, ...model]);
	}

	private async check(
		resource: string,
		action: string,
		args: readonly unknown[],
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
		return (await handler.call(policy, ...args)) === true;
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
		// A misspelled check is a fault in the application, not a denial.
		const problem = this.problem(resource, action);

		if (problem) {
			throw new TypeError(problem);
		}

		if (!(await this.allows(resource, action, user, ...model))) {
			throw new PolicyDeniedError(user);
		}
	}

	/** The route binder already checked which action accepts the model it loaded. */
	async authorizeRecord(
		resource: string,
		action: string,
		user: unknown,
		model: unknown,
		context?: object,
	): Promise<void> {
		if (!(await this.check(resource, action, context ? [user, model, context] : [user, model]))) {
			throw new PolicyDeniedError(user);
		}
	}
}

/** Consumer decisions and composition registration are separate capabilities. */
type PolicyAuthorizer = Pick<PolicyGate, 'allows' | 'authorize' | 'authorizeRecord'>;

type PolicyRegistry = Pick<PolicyGate, 'problem' | 'register'>;

export type { PolicyAuthorizer, PolicyDecision, PolicyClass, PolicyRegistry, RoutePolicy };
export {
	COLLECTION_POLICY_ACTIONS,
	isPolicyClass,
	Policy,
	PolicyDeniedError,
	PolicyGate,
	policyResourceName,
	RECORD_POLICY_ACTIONS,
};
