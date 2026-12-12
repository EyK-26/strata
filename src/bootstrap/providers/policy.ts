import { PolicyGate } from '@getstrata/core/auth/policy';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { CORE_POLICY_GATE_TOKEN, CORE_POLICY_REGISTRY_TOKEN } from '../config';
import type { ServiceProvider } from '../contracts';

function createPolicyProvider(
	environment: Readonly<Record<string, string | undefined>>,
): ServiceProvider {
	const production = isProductionEnv(environment);

	return {
		name: 'core.policy',
		register({ container }) {
			const gate = new PolicyGate(undefined, {
				onUnknownResource: production
					? undefined
					: (resource) =>
							console.warn(
								`Unknown policy resource ${JSON.stringify(resource)}. Register it in defineApp({ policies }) or a module's policies map.`,
							),
			});

			container.set(CORE_POLICY_GATE_TOKEN, gate);
			container.set(CORE_POLICY_REGISTRY_TOKEN, gate);
		},
	};
}

// Standalone registration has no application environment, so diagnostics stay off.
const policyProvider = createPolicyProvider({});

export { createPolicyProvider };
export default policyProvider;
