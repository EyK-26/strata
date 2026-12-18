import {
	createSchedulerLeaseStore,
	runDueScheduledTasks,
	Schedule,
} from '@getstrata/core/scheduler/schedule';
import { RedisClient } from 'bun';

const [namespace, date, mode] = process.argv.slice(2);
if (!namespace || !date || !mode || !process.env.REDIS_URL)
	throw new Error('Missing scheduler worker configuration.');
const client = new RedisClient(process.env.REDIS_URL);
const schedule = new Schedule().command(
	'* * * * *',
	'effect',
	async ({ signal, assertOwnership }) => {
		if (mode === 'replay') {
			await assertOwnership();
		}

		await client.incr(`${namespace}:effects`);

		if (mode === 'hold')
			await new Promise<void>((resolve) =>
				signal.addEventListener('abort', () => resolve(), { once: true }),
			);
		else if (mode === 'once') await Bun.sleep(900);
	},
);
const settings = {
	coordination: 'redis',
	namespace,
	redisUrl: process.env.REDIS_URL,
	leaseMs: 300,
	commandTimeoutMs: 75,
} as const;
const leaseStore = createSchedulerLeaseStore(settings);
try {
	const completed = await runDueScheduledTasks(schedule, new Date(date), {
		...settings,
		leaseStore,
		renewalMs: 70,
		completedRetentionMs: 2000,
	});
	console.log(JSON.stringify({ completed }));
} finally {
	leaseStore?.close();
	client.close();
}
