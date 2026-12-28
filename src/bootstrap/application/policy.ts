import { type Policy, type PolicyClass, PolicyGate, policyResourceName } from '#core/auth/policy';
import { CORE_POLICY_GATE_TOKEN, CORE_POLICY_REGISTRY_TOKEN } from '#core/contracts/serviceTokens';
import { type ServiceDeclaration, valueService } from '#core/contracts/services';
import { isProductionEnv } from '#core/runtime/appEnv';

/** The declared policies by resource; no two share one. */
export function declaredPolicies(policies: readonly PolicyClass[]): ReadonlyMap<string, Policy> {
	return new Map(policies.map((Declared) => [policyResourceName(Declared), new Declared()]));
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
