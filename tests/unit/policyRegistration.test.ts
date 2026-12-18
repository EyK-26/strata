import { expect, spyOn, test } from 'bun:test';

import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { definePolicies, Policy, PolicyGate, policyResource } from '@getstrata/core/auth/policy';
import { CORE_POLICY_GATE_TOKEN } from '@getstrata/core/contracts/serviceTokens';

import policyProvider, { createPolicyProvider } from '../../src/bootstrap/providers/policy';

import { createMockDependencies } from './testHelpers';

class ViewPolicy extends Policy {
	override view() {
		return true;
	}
}

test('policy maps snapshot resource keys and resource helpers reject unregistered runtime values', () => {
	const source = { notes: new ViewPolicy() };

	const policies = definePolicies(source);

	source.notes = new ViewPolicy();
	expect(Object.isFrozen(policies)).toBe(true);
	expect(policies.notes).not.toBe(source.notes);
	expect(policyResource(policies, 'notes')).toBe('notes');
	expect(() => Reflect.apply(policyResource, undefined, [policies, 'missing'])).toThrow(
		'Unknown policy resource "missing".',
	);
});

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

			const provider = createPolicyProvider(environment);

			environment.APP_ENV = 'changed-after-composition';
			const container = new ServiceContainer();

			const dependencies = createMockDependencies(container);

			await provider.register?.({
				container,
				config: new ConfigStore(),
				dependencies,
				invoke: dependencies.invoke,
				onCleanup() {},
			});
			warn.mockClear();
			expect(
				await container.resolve(CORE_POLICY_GATE_TOKEN).allows('missing', 'viewAny', null),
			).toBe(false);
			expect(warn).toHaveBeenCalledTimes(APP_ENV === 'development' ? 1 : 0);

			if (APP_ENV === 'development') {
				expect(warn.mock.calls[0]?.[0]).toContain('defineApp({ policies })');
			}
		}

		const container = new ServiceContainer();

		const dependencies = createMockDependencies(container);

		await policyProvider.register?.({
			container,
			config: new ConfigStore(),
			dependencies,
			invoke: dependencies.invoke,
			onCleanup() {},
		});
		expect(container.has(CORE_POLICY_GATE_TOKEN)).toBe(true);
	} finally {
		warn.mockRestore();
	}
});
