import { PolicyGate } from '@getstrata/core/auth/policy';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { CORE_POLICY_GATE_TOKEN, CORE_POLICY_REGISTRY_TOKEN } from '../config';

import type { AssemblyStep } from './assembly';

function createPolicyProvider(
	environment: Readonly<Record<string, string | undefined>>,
): AssemblyStep {
	const production = isProductionEnv(environment);

	return {
		name: 'core.policy',
		register({ container }) {
			const gate = new PolicyGate(undefined, {
				onUnknownResource: production
					? undefined
					: (resource) =>
							console.warn(
								`Unknown policy resource ${JSON.stringify(resource)}. Put a policy for it in src/policies or a module's policies.`,
							),
			});

			container.set(CORE_POLICY_GATE_TOKEN, gate);
			container.set(CORE_POLICY_REGISTRY_TOKEN, gate);
		},
	};
}

export { createPolicyProvider };
