import { APPLICATION_SETTINGS } from '#bootstrap/config';
import type { AppDependencies } from '#bootstrap/contracts';
/** Compiled against source and packed package exports; not executed. */
import {
	createHealthProbeBindings,
	createHealthProbeRuntime,
	createHealthRoutes,
	type HealthProbeOptions,
} from '#bootstrap/health';

export function healthProbeContract(dependencies: AppDependencies): void {
	const options: HealthProbeOptions = {
		invoke: dependencies.invoke,
		redisUrl: 'redis://cache.test',
		schemaCheck: async (signal) => !signal.aborted,
	};

	const probes = createHealthProbeRuntime(options);

	createHealthProbeBindings(options);
	const routes = createHealthRoutes(probes, {
		debug: dependencies.container.has(APPLICATION_SETTINGS),
	});

	routes['/ready'](new Request('https://app.test/ready'));
}
