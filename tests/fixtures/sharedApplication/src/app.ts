/** An application whose test files say on stdout what they do with it. */
import { defineApplication } from '#bootstrap/application';
import { defineJob } from '#bootstrap/jobs';
import { defineRoutes, get } from '#bootstrap/routes';
import { resourceService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';

export const handled: string[] = [];

export const Remember = defineJob({
	name: 'remember',
	handle: ({ what }: { what: string }) => void handled.push(what),
});

let opened = 0;

const drawer = resourceService(createServiceToken<number>('shared.drawer'), {
	create: () => ({
		name: 'shared.drawer',
		open: () => {
			console.log(`open ${++opened}`);

			return { ok: true, value: opened };
		},
		close: (number) => {
			console.log(`close ${number}`);

			if (process.env.STUCK) {
				throw new Error('The drawer is stuck.');
			}
		},
	}),
});

export default defineApplication({
	name: 'shared',
	metrics: true,
	throttles: { few: { maxAttempts: 1, decaySeconds: 3600 } },
	routes: { api: defineRoutes({ few: get('/few', () => 'few', { throttle: 'few' }) }) },
	register: { jobs: [Remember], providers: [drawer] },
});
