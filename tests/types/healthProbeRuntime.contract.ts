import type { AppDependencies } from '@getstrata/bootstrap/contracts';
/** Compiled against source and packed package exports; not executed. */
import {
	createHealthProbeBindings,
	createHealthProbeRuntime,
	createHealthRoutes,
	type HealthProbeOptions,
} from '@getstrata/bootstrap/health';

export function healthProbeContract(dependencies: AppDependencies): void {
	const options: HealthProbeOptions = {
		invoke: dependencies.invoke,
		redisClient: { ping: async () => 'PONG', close() {} },
		schemaCheck: async (signal) => !signal.aborted,
	};

	const probes = createHealthProbeRuntime(options);

	createHealthProbeBindings(options);
	const routes = createHealthRoutes(dependencies, { probes, pingOnHealth: true });

	routes['/ready'](new Request('https://app.test/ready'));
	routes.close();
}
