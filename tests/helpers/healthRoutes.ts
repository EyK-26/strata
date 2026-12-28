import { afterEach } from 'bun:test';

import { APPLICATION_SETTINGS } from '#bootstrap/config';
import type { AppDependencies } from '#bootstrap/contracts';
import {
	createHealthProbeRuntime,
	createHealthRoutes,
	type HealthProbeOptions,
	type HealthProbeRuntime,
} from '#bootstrap/health';

const runtimes = new Set<HealthProbeRuntime>();

afterEach(async () => {
	await Promise.all([...runtimes].map((probes) => probes.close()));
	runtimes.clear();
});

/** Health routes over checks of their own, which close after the test. */
export function healthRoutes(
	dependencies: AppDependencies,
	{ schemaCheck }: Pick<HealthProbeOptions, 'schemaCheck'> = {},
) {
	const { container, invoke } = dependencies;

	const settings = container.has(APPLICATION_SETTINGS)
		? container.resolve(APPLICATION_SETTINGS)
		: undefined;

	const probes = createHealthProbeRuntime({
		invoke,
		redisUrl: settings?.redisUrl || undefined,
		schemaCheck,
	});

	runtimes.add(probes);

	return createHealthRoutes(probes, { debug: settings?.debug === true });
}
