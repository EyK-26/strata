/** A normal module extension in a fresh generated app, with deliberate failure inputs. */
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { defineRoutes, get } from '@getstrata/bootstrap/routes';
import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken, type ServiceToken } from '@getstrata/core/contracts/token';

import { acquire, current } from './state.ts';

const first = createServiceToken<string>('owned-startup-A');

const second = createServiceToken<string>('owned-startup-B');

const third = createServiceToken<string>('owned-startup-C');

/** The service that fails to open, after A and B have opened and have something to release. */
const failing = resourceService(third, {
	dependencies: [first, second],
	create: () => ({
		name: 'owned-startup-C',
		open() {
			const attempt = current;

			if (
				['open-failure', 'close-failure', 'flush-failure', 'startup-drain-failure'].includes(
					attempt.mode,
				)
			) {
				return { ok: false, error: attempt.startupError, disposition: 'not-acquired' };
			}

			return { ok: true, value: 'C' };
		},
		close() {},
	}),
});

/** One owned server per service; B is declared after A, so it opens later and closes earlier. */
function owned(label: string, token: ServiceToken<string>, after: readonly ServiceToken<string>[]) {
	return resourceService(token, {
		dependencies: after,
		create: () => {
			const attempt = current;

			let resource: ReturnType<typeof acquire> | undefined;

			return {
				name: `owned-startup-${label}`,
				open() {
					resource = acquire(attempt, label);

					return { ok: true as const, value: label };
				},
				drain() {
					attempt.events.push(`${label}.drain`);

					if (label === 'B' && attempt.mode === 'drain-failure') {
						throw attempt.drainError;
					}
				},
				flush() {
					attempt.events.push(`${label}.flush`);

					if (label === 'B' && attempt.mode === 'flush-failure') {
						throw attempt.cleanupError;
					}
				},
				async close() {
					attempt.events.push(`${label}.close`);
					await resource?.server.stop(true);

					if (resource) {
						resource.closed++;
					}

					if (
						label === 'B' &&
						['close-failure', 'native-bind-close-failure'].includes(attempt.mode)
					) {
						throw attempt.cleanupError;
					}
				},
			};
		},
	});
}

/** Counts its construction, which is when the routes of the module are built. */
class ProbeController {
	constructor() {
		current.factoryCalls++;

		if (current.mode === 'route-factory-failure') {
			throw current.startupError;
		}
	}

	handle() {
		current.handlers++;

		if (current.mode === 'late-handler-failure') {
			throw current.startupError;
		}

		return new Response('owned-app-handler');
	}
}

/** Built per boot, so that one mode can declare a pattern the server refuses to bind. */
function probeRoutes() {
	return defineRoutes({
		probe: get('/startup-probe', [ProbeController, 'handle'], {
			summary: 'owned-startup-probe',
		}),
		...(current?.mode === 'native-bad-pattern'
			? { duplicate: get('/duplicate/:id/:id', [ProbeController, 'handle']) }
			: {}),
	});
}

const module: AppModule = {
	name: 'owned-startup-probe',
	providers: [owned('A', first, []), owned('B', second, []), failing],
	get routes() {
		return probeRoutes();
	},
};

export default module;
