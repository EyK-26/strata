// queue:retry against the sync driver (ResilientQueue, asyncDispatch=false): the replay runs
// inline; when it fails again it records a new failed_job row AND the original row survives.
import { queueRetryCommand } from '/home/user/strata/packages/strata-cli/src/queueFailed';
import { Job } from '/home/user/strata/src/core/queue/index';
import { JobRegistry } from '/home/user/strata/src/core/queue/jobRegistry';
import { createSystemQueueServices } from '/home/user/strata/src/core/queue/queueServices';
import { ResilientQueue } from '/home/user/strata/src/core/queue/resilientQueue';
import { createQueuePersistenceFixture } from '/home/user/strata/tests/helpers/queuePersistence';

const fixture = await createQueuePersistenceFixture();

const services = createSystemQueueServices(fixture.invoke, {
	// A tenant that no longer exists: permanent tenant failure, recorded without retries.
	resolveTenant: async () => null,
});

let runs = 0;

class Report extends Job<{ n: number }> {
	static override readonly jobName = 'report';
	override async handle() {
		runs++;
		throw new Error('handler still failing');
	}
}

const registry = new JobRegistry();

registry.register('report', () => new Report());

const queue = new ResilientQueue(services, registry, false, { maxAttempts: 2, backoffMs: 0 });

// A row as the Redis worker would have written it for a failing handler.
const first = await services.recordFailure({
	jobName: 'report',
	jobId: 'job-1',
	payload: { n: 1 },
	exception: 'Error: handler still failing',
});

const list = async () =>
	(await services.listRecent()).map((r) => `#${r.id} ${r.job_name} ${r.job_id} ${r.exception.split('\n')[0]}`);

console.log('before retry:', await list());

for (let i = 0; i < 2; i++) {
	try {
		await queueRetryCommand(String(first.id), () => ({
			application: { stop: async () => ({ successful: true, errors: [] }) } as never,
			invoke: fixture.invoke,
			queueServices: services,
			queue,
			registry,
		}));
		console.log('retry resolved');
	} catch (error) {
		console.log('retry rejected:', (error as Error).message);
	}
}

console.log('handler runs:', runs);
console.log('after 2 retries of #' + first.id + ':', await list());
await fixture.application.stop();
