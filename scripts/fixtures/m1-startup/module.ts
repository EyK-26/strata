/** A normal module extension in a fresh generated app, with deliberate failure inputs. */
import type { AppModule, ServiceProvider } from '@getstrata/bootstrap/contracts';
import { defineRoutes, get } from '@getstrata/bootstrap/routes';

import { acquire, current } from './state.ts';

function provider(label: string): ServiceProvider {
	return {
		name: `owned-startup-${label}`,
		register({ onCleanup, dependencies }) {
			const attempt = current;

			const resource = acquire(attempt, label);

			onCleanup(async () => {
				attempt.events.push(`${label}.close`);
				await resource.server.stop(true);
				resource.closed++;

				if (
					label === 'B' &&
					['close-failure', 'native-bind-close-failure'].includes(attempt.mode)
				) {
					throw attempt.cleanupError;
				}
			});
			onCleanup(() => {
				attempt.events.push(`${label}.flush`);

				if (label === 'B' && attempt.mode === 'flush-failure') {
					throw attempt.cleanupError;
				}
			}, 'flush');
			onCleanup(() => {
				attempt.events.push(`${label}.drain`);

				if (label === 'B' && ['drain-failure', 'startup-drain-failure'].includes(attempt.mode)) {
					throw attempt.drainError;
				}
			}, 'drain');

			if (label === 'B' && attempt.mode === 'dependency-missing') {
				delete dependencies.cache;
			}

			if (label === 'B' && attempt.mode === 'register-failure') {
				throw attempt.startupError;
			}
		},
		async boot() {
			const attempt = current;

			attempt.events.push(`${label}.boot`);
			await Promise.resolve();

			if (
				label === 'A' &&
				['boot-failure', 'close-failure', 'flush-failure', 'startup-drain-failure'].includes(
					attempt.mode,
				)
			) {
				throw attempt.startupError;
			}
		},
	};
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
		...(current.mode === 'native-bad-pattern'
			? { duplicate: get('/duplicate/:id/:id', [ProbeController, 'handle']) }
			: {}),
	});
}

const module: AppModule = {
	name: 'owned-startup-probe',
	providers: [provider('A'), provider('B')],
	get routes() {
		return probeRoutes();
	},
};

export default module;
