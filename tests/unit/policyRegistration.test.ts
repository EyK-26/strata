import { expect, spyOn, test } from 'bun:test';

import { Policy, PolicyGate, policyResourceName } from '#core/auth/policy';
import { CORE_POLICY_GATE_TOKEN } from '#core/contracts/serviceTokens';

import { createPolicyServices } from '../../src/bootstrap/application/policy';
import { startServices } from '../helpers/startServices';

class ViewPolicy extends Policy {
	override view() {
		return true;
	}
}

test('unknown resource diagnostics do not grant access or replace ordinary denials', async () => {
	const unknown: string[] = [];

	const gate = new PolicyGate(undefined, { onUnknownResource: (name) => void unknown.push(name) });

	gate.register('notes', new ViewPolicy());
	expect(await gate.allows('missing', 'viewAny', null)).toBe(false);
	expect(await gate.allows('notes', 'create', null)).toBe(false);
	expect(unknown).toEqual(['missing']);
});

test('bootstrap captures development diagnostics and keeps production and staging denial quiet', async () => {
	const warn = spyOn(console, 'warn').mockImplementation(() => {});

	try {
		for (const APP_ENV of ['development', 'production', 'staging']) {
			const environment = { APP_ENV };

			const services = createPolicyServices(environment, new Map());

			environment.APP_ENV = 'changed-after-composition';
			const { container } = await startServices(services);

			warn.mockClear();
			expect(
				await container.resolve(CORE_POLICY_GATE_TOKEN).allows('missing', 'viewAny', null),
			).toBe(false);
			expect(warn).toHaveBeenCalledTimes(APP_ENV === 'development' ? 1 : 0);

			if (APP_ENV === 'development') {
				expect(warn.mock.calls[0]?.[0]).toContain('src/policies');
			}
		}

		const { container } = await startServices(createPolicyServices({}, new Map()));

		expect(container.has(CORE_POLICY_GATE_TOKEN)).toBe(true);
	} finally {
		warn.mockRestore();
	}
});

test('a policy class that names no resource is refused', () => {
	class Nameless extends Policy {
		static resource = '';
	}

	expect(() => policyResourceName(Nameless)).toThrow('Policy class Nameless names no resource');
});
