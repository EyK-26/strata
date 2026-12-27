import { describe, expect, test } from 'bun:test';

import { createServiceToken } from '#core/contracts/token';

import { ServiceContainer } from '../../src/core/contracts/container';

describe('core contracts', () => {
	test('typed tokens preserve opaque identity', () => {
		const container = new ServiceContainer();

		const token = createServiceToken<{ count: number }>('typed.counter');

		expect(Object.isFrozen(token)).toBe(true);
		const sameName = createServiceToken<{ count: number }>('typed.counter');

		expect(sameName).not.toBe(token);
		const instance = { count: 10 };

		expect(container.set(token, instance)).toBe(instance);
		container.set(sameName, { count: 11 });
		expect(container.has(token)).toBe(true);
		expect(container.resolve(token)).toBe(instance);
		expect(container.resolve(sameName).count).toBe(11);
		expect(() => container.resolve(createServiceToken<number>('missing'))).toThrow(
			'Service "missing" is not registered.',
		);
		expect(() => createServiceToken('   ')).toThrow(
			'Service token name must be a nonempty string.',
		);
	});

	test('a container reads its sealed parent, and a sealed one takes no value', () => {
		const token = createServiceToken<string>('inherited');

		const absent = createServiceToken<undefined>('undefined value');

		const parent = new ServiceContainer();

		parent.set(token, 'parent');
		parent.set(absent, undefined);
		expect(() => new ServiceContainer(parent)).toThrow('parent must be sealed');
		parent.seal();
		const child = new ServiceContainer(parent);

		expect(child.has(absent)).toBe(true);
		expect(child.resolve(absent)).toBeUndefined();
		expect(child.resolve(token)).toBe('parent');
		child.set(token, 'child');
		expect([child.resolve(token), parent.resolve(token)]).toEqual(['child', 'parent']);
		expect(() => parent.set(token, 'late')).toThrow('Service composition is sealed.');
	});
});
