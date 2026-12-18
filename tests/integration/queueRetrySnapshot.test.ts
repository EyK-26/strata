import { expect, test } from 'bun:test';

import { Job } from '@getstrata/core/queue';

import { defineTestApplication } from '../helpers/definedApplication';

test('an application retains its boot retry policy when the environment changes before startup', async () => {
	const fixture = await defineTestApplication({}, 'queue_retry_snapshot');

	const environment = {
		...fixture.environment,
		QUEUE_DRIVER: 'sync',
		QUEUE_MAX_ATTEMPTS: '3',
		QUEUE_BACKOFF_MS: '0',
	};

	const prior = process.env.QUEUE_MAX_ATTEMPTS;

	let attempts = 0;

	class Retry extends Job {
		static override readonly jobName = 'application.snapshot.retry';
		async handle() {
			attempts++;

			if (attempts < 3) {
				throw new Error('transient');
			}
		}
	}

	try {
		const startup = fixture.app.bootstrapApp({ environment });

		// Neither the caller's object nor the process environment retargets the boot.
		environment.QUEUE_MAX_ATTEMPTS = '1';
		process.env.QUEUE_MAX_ATTEMPTS = '1';
		const app = await startup;

		try {
			app.registry.register(Retry.jobName, () => new Retry());
			await app.queue.dispatch(new Retry(), {});
			expect(attempts).toBe(3);
		} finally {
			expect((await app.application.stop()).successful).toBe(true);
		}
	} finally {
		if (prior === undefined) {
			delete process.env.QUEUE_MAX_ATTEMPTS;
		} else {
			process.env.QUEUE_MAX_ATTEMPTS = prior;
		}

		await fixture.cleanup();
	}
});
