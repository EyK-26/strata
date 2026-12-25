import { expect, test } from 'bun:test';

import type { ApplicationAuthServices } from '../../../src/bootstrap/application/compose';
import { referenceQueueDefinition } from '../../../src/cli/commands/queueApplication';

const definition = (environment: Readonly<Record<string, string | undefined>> = {}) =>
	referenceQueueDefinition(environment, '/reference-root', []);

test('the reference queue application never migrates at boot', async () => {
	await expect(definition().migrate?.()).resolves.toBeUndefined();
});

test('the reference queue application refuses HTTP authentication', () => {
	// Neither function reads its arguments, so none are passed.
	const services: ApplicationAuthServices = Reflect.apply(definition().auth.create, undefined, []);

	expect(() => Reflect.apply(services.metadata, undefined, [])).toThrow(
		'The reference queue CLI serves no HTTP requests.',
	);
});

test('the reference queue application follows the environment tenancy driver', () => {
	expect(definition({ TENANCY_DRIVER: 'rls' }).tenancy).toBe('rls');
	expect(definition({}).tenancy).toBe('none');
	expect(definition().root).toBe('/reference-root');
});
