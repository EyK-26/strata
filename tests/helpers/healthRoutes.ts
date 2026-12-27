import { afterEach } from 'bun:test';

import { APPLICATION_SETTINGS } from '#bootstrap/config';
import type { AppDependencies } from '#bootstrap/contracts';
import {
	createHealthProbeRuntime,
	createHealthRoutes,
	type HealthProbeOptions,
	type HealthProbeRuntime,
} from '#bootstrap/health';

type RouteOptions = Omit<Parameters<typeof createHealthRoutes>[1], 'probes'>;

const runtimes = new Set<HealthProbeRuntime>();

afterEach(async () => {
	await Promise.all([...runtimes].map((probes) => probes.close()));
	runtimes.clear();
});

/** Health routes over checks of their own, which close after the test. */
export function healthRoutes(
	dependencies: AppDependencies,
	{
		schemaCheck,
		extra,
		...options
	}: RouteOptions & Pick<HealthProbeOptions, 'schemaCheck' | 'extra'> = {},
) {
	const { container, invoke } = dependencies;

	const redisUrl = container.has(APPLICATION_SETTINGS)
		? container.resolve(APPLICATION_SETTINGS).redisUrl
		: '';

	const probes = createHealthProbeRuntime({
		invoke,
		redisUrl: redisUrl || undefined,
		schemaCheck,
		extra,
	});

	runtimes.add(probes);

	return createHealthRoutes(dependencies, { ...options, probes });
}
