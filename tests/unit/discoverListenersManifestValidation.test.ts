import { describe, expect, test } from 'bun:test';

import {
	defineEventListener,
	discoverListeners,
	type ListenerDeclarations,
} from '@getstrata/bootstrap/discoverListeners';

const legacyMessage = (location: string) =>
	`Listener ${location} must export services and repositoryEffects declarations; registrar callbacks are no longer supported.`;

describe('discoverListeners manifest validation', () => {
	test('rejects legacy registrar-callback listener objects', async () => {
		const legacy = { register: () => undefined } as unknown as ListenerDeclarations;

		await expect(discoverListeners({ manifest: [legacy] })).rejects.toThrow(
			new TypeError(legacyMessage('manifest[0]')),
		);
	});

	test('rejects declarations whose fields are accessors or non-arrays, naming the entry', async () => {
		const valid = defineEventListener('fixture.event', () => {});

		const accessor = Object.defineProperty({ repositoryEffects: [] }, 'services', {
			get: () => [],
			enumerable: true,
		}) as unknown as ListenerDeclarations;

		const nonArray = { services: [], repositoryEffects: {} } as unknown as ListenerDeclarations;

		await expect(discoverListeners({ manifest: [valid, accessor] })).rejects.toThrow(
			new TypeError(legacyMessage('manifest[1]')),
		);
		await expect(discoverListeners({ manifest: [valid, nonArray] })).rejects.toThrow(
			new TypeError(legacyMessage('manifest[1]')),
		);
		expect(await discoverListeners({ manifest: [valid] })).toHaveLength(1);
	});

	test('appends module declarations after manifest entries and deduplicates shared declarations', async () => {
		const first = defineEventListener('fixture.first', () => {});

		const second = defineEventListener('fixture.second', () => {});

		const declarations = await discoverListeners({ manifest: [first] }, [first, second]);

		expect(declarations).toEqual([first, second]);
		expect(declarations[1]).not.toBe(second);
		expect(Object.isFrozen(declarations[1]?.services)).toBeTrue();
	});
});
