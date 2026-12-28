/** A normal module extension in a fresh generated app, whose second service fails to close. */
import type { AppModule } from '@getstrata/framework/application';
import { defineRoutes, get } from '@getstrata/framework/routes';
import {
	createServiceToken,
	resourceService,
	type ServiceToken,
} from '@getstrata/framework/services';

import { acquire, built, cleanupError, events } from './state.ts';

const first = createServiceToken<string>('owned-startup-A');

const second = createServiceToken<string>('owned-startup-B');

/** One owned server per service; B is declared after A, so it opens later and closes earlier. */
function owned(label: string, token: ServiceToken<string>) {
	return resourceService(token, {
		dependencies: [],
		create: () => {
			let resource: ReturnType<typeof acquire> | undefined;

			return {
				name: `owned-startup-${label}`,
				open() {
					resource = acquire(label);

					return { ok: true as const, value: label };
				},
				async close() {
					events.push(`${label}.close`);
					await resource?.server.stop(true);

					if (resource) {
						resource.closed++;
					}

					if (label === 'B') {
						throw cleanupError;
					}
				},
			};
		},
	});
}

/** Counts its construction, which is when the routes of the module are built. */
class ProbeController {
	constructor() {
		built.controllers++;
	}

	handle() {
		return new Response('owned-app-handler');
	}
}

const module: AppModule = {
	name: 'owned-startup-probe',
	providers: [owned('A', first), owned('B', second)],
	routes: defineRoutes({
		probe: get('/startup-probe', [ProbeController, 'handle']),
	}),
};

export default module;
