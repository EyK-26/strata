import { describe, expect, test } from 'bun:test';

import type { AssemblyStep } from '../../src/bootstrap/application/assembly';
import { createApplicationContext } from '../../src/bootstrap/application/context';
import { startProviderContext } from '../helpers/providerContext';

describe('application context guards', () => {
	test('untyped callers must pass an explicit definition and connection', () => {
		expect(() => createApplicationContext(undefined as never)).toThrow(
			new TypeError('Explicit application definition and connection are required.'),
		);
	});

	test('providers cannot register cleanup for an unknown shutdown phase', async () => {
		let registered = false;

		const provider: AssemblyStep = {
			name: 'bad-phase',
			register({ onCleanup }) {
				onCleanup(() => {}, 'shutdown' as never);
				registered = true;
			},
		};

		await expect(startProviderContext([provider])).rejects.toThrow(
			new TypeError('Unknown provider cleanup phase.'),
		);
		expect(registered).toBe(false);
	});
});
