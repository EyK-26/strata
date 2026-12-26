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

type PolicyAction<T> = {
	[K in keyof T]: T[K] extends (...args: never[]) => PolicyDecision ? K : never;
}[keyof T] &
	string;

type PolicyArguments<T> = T extends (...args: infer Args) => PolicyDecision ? Args : never;

/** Actions decided from the user alone, so a route can check them before loading a record. */
type RoutePolicyAction<T> = {
	[K in PolicyAction<T>]: T[K] extends (user: never) => PolicyDecision ? K : never;
}[PolicyAction<T>] &
	Exclude<PolicyAction<T>, BaseRecordAction>;

type BaseRecordAction = 'view' | 'update' | 'delete';

type RecordPolicyAction<T> =
	| Extract<PolicyAction<T>, BaseRecordAction>
	| Exclude<PolicyAction<T>, RoutePolicyAction<T> | 'viewAny' | 'create'>;

type RecordPolicyModel<T> =
	PolicyArguments<T> extends [unknown, infer Model, ...unknown[]] ? Model : unknown;

// Module-owned: this canonical subpath is the one copy, as it is for the Policy class.
const ROUTE_POLICY: unique symbol = Symbol('strata.routePolicy');

const RECORD_POLICY: unique symbol = Symbol('strata.recordPolicy');

declare const RECORD_MODEL: unique symbol;

/** A route policy check built by `routePolicy`, against the application's own policy map. */
interface CheckedRoutePolicy {
	readonly resource: string;
	readonly action: string;
	readonly [ROUTE_POLICY]: true;
}

/** A checked policy action and the model type accepted by that action. */
interface CheckedRecordPolicy<Model> {
	readonly resource: string;
	readonly action: string;
	readonly [RECORD_POLICY]: true;
	readonly [RECORD_MODEL]?: (model: Model) => void;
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

/** Check a route's record-less policy action against the policy class that decides it. */
function routePolicy<Instance extends Policy, Action extends RoutePolicyAction<Instance>>(
	policy: PolicyClass<Instance>,
	action: Action,
): CheckedRoutePolicy {
	const resource = assertPolicyAction(policy, action);

	if (['view', 'update', 'delete'].includes(action)) {
		throw new TypeError(`Policy action ${JSON.stringify(action)} requires a record.`);
	}

	return Object.freeze({ resource, action, [ROUTE_POLICY]: true as const });
}

/** Check a bound record's policy against the policy class that decides it. */
function recordPolicy<Instance extends Policy, Action extends RecordPolicyAction<Instance>>(
	policy: PolicyClass<Instance>,
	action: Action,
): CheckedRecordPolicy<RecordPolicyModel<Instance[Action]>> {
	const resource = assertPolicyAction(policy, action);

	if (action === 'viewAny' || action === 'create') {
		throw new TypeError(`Policy action ${JSON.stringify(action)} applies to a collection.`);
	}

	return Object.freeze({ resource, action, [RECORD_POLICY]: true as const });
}

/**
 * The check of a resource route: the action of a conventional route, or the key of an extra one.
 * It serves a route with a record and one without; a policy without a method of that name denies.
 */
function resourceActionPolicy(
	resource: string,
	action: string,
): CheckedRoutePolicy & CheckedRecordPolicy<never> {
	return Object.freeze({
		resource,
		action,
		[ROUTE_POLICY]: true as const,
		[RECORD_POLICY]: true as const,
	});
}

/** The resource of `policy`, once it has a method `action`. */
function assertPolicyAction(policy: PolicyClass, action: string): string {
	const resource = policyResourceName(policy);

	if (
		typeof action !== 'string' ||
		BLOCKED_POLICY_ACTIONS.has(action) ||
		typeof Reflect.get(policy.prototype, action) !== 'function'
	) {
		throw new TypeError(
			`Unknown policy action ${JSON.stringify(String(action))} for ${JSON.stringify(resource)}.`,
		);
	}

	return resource;
}

function isCheckedRoutePolicy(policy: object): policy is CheckedRoutePolicy {
	return Object.hasOwn(policy, ROUTE_POLICY);
}

function isCheckedRecordPolicy(policy: object): boolean {
	return Object.hasOwn(policy, RECORD_POLICY);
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

	/** Why no decision about `action` on `resource` can be made, or `undefined` if one can. */
	problem(resource: string, action: string): string | undefined {
		const policy = this.policies.get(resource);

		if (!policy) {
			const registered = [...this.policies.keys()].sort().join('", "');

			return `No policy is registered as "${resource}"${registered ? ` (registered: "${registered}")` : ''}: put one in src/policies or in a module's policies. A policy class is registered under its static resource, else the plural of its name without "Policy".`;
		}

		return !BLOCKED_POLICY_ACTIONS.has(action) && typeof Reflect.get(policy, action) === 'function'
			? undefined
			: `Policy class ${policy.constructor.name} ("${resource}") has no method "${action}".`;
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

export type {
	CheckedRecordPolicy,
	PolicyAuthorizer,
	PolicyDecision,
	PolicyClass,
	PolicyRegistry,
	RoutePolicy,
};
export {
	resourceActionPolicy,
	isCheckedRecordPolicy,
	isCheckedRoutePolicy,
	Policy,
	PolicyDeniedError,
	PolicyGate,
	policyResourceName,
	recordPolicy,
	routePolicy,
};
