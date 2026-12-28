/** An application whose only job and only durable listener end the process that runs them. */
import { appendFileSync } from 'node:fs';

import { Job, type JobContext } from '#core/queue/index';

import { defineApplication } from '../../src/bootstrap/application/definition';

const EVENT = 'self-killing.happened';

/** Says that it ran, where no transaction takes it back, and ends the process at once. */
function killWorker(work: string): Promise<void> {
	appendFileSync(process.env.STARTS_FILE ?? '', `${work}\n`);
	process.kill(process.pid, 'SIGKILL');

	return new Promise(() => {});
}

class SelfKillingJob extends Job {
	static override readonly jobName = 'self-killing';
	override readonly maxAttempts = 2;

	override handle(_payload: object, context?: JobContext) {
		return killWorker(`attempt ${context?.attempt}`);
	}
}

const selfKillingApplication = defineApplication({
	name: 'self-killing-application',
	register: {
		modules: [],
		models: [],
		policies: [],
		providers: [],
		jobs: [SelfKillingJob],
		listeners: [
			{
				name: 'self-killing',
				event: EVENT,
				handle: () => killWorker('delivery'),
			},
		],
	},
});

export { EVENT, SelfKillingJob, selfKillingApplication };
