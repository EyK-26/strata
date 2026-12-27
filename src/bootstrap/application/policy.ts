import { type Policy, type PolicyClass, PolicyGate, policyResourceName } from '#core/auth/policy';
import { CORE_POLICY_GATE_TOKEN, CORE_POLICY_REGISTRY_TOKEN } from '#core/contracts/serviceTokens';
import { type ServiceDeclaration, valueService } from '#core/contracts/services';
import { isProductionEnv } from '#core/runtime/appEnv';

/** The policies of the application and its modules by resource, each registered once. */
export function declaredPolicies(
	owners: readonly (readonly [owner: string, policies: readonly PolicyClass[]])[],
): ReadonlyMap<string, Policy> {
	const registered = new Map<string, string>();

	const policies = new Map<string, Policy>();

	for (const [owner, declared] of owners) {
		for (const Declared of declared) {
			const name = policyResourceName(Declared);

			const previous = registered.get(name);

			if (previous !== undefined) {
				throw new Error(`Policy resource "${name}" is registered by ${previous} and by ${owner}.`);
			}

			registered.set(name, owner);
			policies.set(name, new Declared());
		}
	}

	return policies;
}

/** The gate that decides for those policies; outside production it warns of an unknown resource. */
export function createPolicyServices(
	environment: Readonly<Record<string, string | undefined>>,
	policies: ReadonlyMap<string, Policy>,
): readonly ServiceDeclaration[] {
	const gate = new PolicyGate(undefined, {
		onUnknownResource: isProductionEnv(environment)
			? undefined
			: (resource) =>
					console.warn(
						`Unknown policy resource ${JSON.stringify(resource)}. Put a policy for it in src/policies or a module's policies.`,
					),
	});

	for (const [name, policy] of policies) {
		gate.register(name, policy);
	}

	return [
		valueService(CORE_POLICY_GATE_TOKEN, gate),
		valueService(CORE_POLICY_REGISTRY_TOKEN, gate),
	];
}
