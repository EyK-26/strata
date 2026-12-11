// Jobs/s through the Redis list or Streams worker of a defineApp application (keys under strata:audit:perf:).
// Usage: bun queueBench.ts <lists|streams> <jobs> [producers=16]
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { RedisClient } from 'bun';
import { Job } from '@getstrata/core/queue';
import { QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { benchDefinition, defineApp } from '../runtime/appFixture';

const transport = process.argv[2] ?? 'lists';
const jobs = Number(process.argv[3] ?? 5000);
const producers = Number(process.argv[4] ?? 16);
const prefix = `strata:audit:perf:q${Date.now()}`;
let handled = 0;
class BenchJob extends Job<{ n: number }> {
	static override readonly jobName = 'bench.count';
	async handle(_payload: { n: number }) {
		if (process.env.JOB_SLEEP_MS) await Bun.sleep(Number(process.env.JOB_SLEEP_MS));
		handled++;
	}
}
const definition = benchDefinition({
	createContextProviders: () => [
		{
			name: 'bench.jobs',
			register({ container }: any) {
				container.resolve(QUEUE_JOB_REGISTRY_TOKEN).register(BenchJob.jobName, () => new BenchJob());
			},
		},
	],
}) as any;
Object.assign(process.env, { QUEUE_DRIVER: 'redis', REDIS_URL: 'redis://localhost:6379', APP_KEY_PREFIX: prefix, QUEUE_REDIS_TRANSPORT: transport });
const db = new Database(join(definition.root, 'database.sqlite'));
db.run('CREATE TABLE failed_job(id INTEGER PRIMARY KEY,job_name TEXT NOT NULL,job_id TEXT,handoff TEXT,payload TEXT NOT NULL,exception TEXT NOT NULL,failed_at DATETIME NOT NULL)');
const app = defineApp(definition);
const producer = await (app as any).bootstrapApp({ migrate: false, mode: 'command' });
const t0 = performance.now();
let next = 0;
await Promise.all(Array.from({ length: producers }, async () => {
	while (next < jobs) {
		const n = next++;
		await producer.queue.dispatch(new BenchJob(), { n });
	}
}));
const enqueueMs = performance.now() - t0;
const redis = new RedisClient('redis://localhost:6379');
const keys = await redis.send('KEYS', [`${prefix}:*`]);
console.log(`[${transport}] enqueue ${jobs} jobs with ${producers} producers: ${enqueueMs.toFixed(0)}ms = ${Math.round(jobs / (enqueueMs / 1000))} jobs/s; keys=${JSON.stringify(keys)}`);

const worker = await (app as any).bootstrapApp({ migrate: false, mode: 'worker' });
Bun.gc(true);
const heap0 = process.memoryUsage().heapUsed;
const w0 = performance.now();
const samples: string[] = [];
void worker.worker.start();
let lastSample = 0;
while (handled < jobs) {
	await Bun.sleep(20);
	if (handled - lastSample >= jobs / 5) {
		lastSample = handled;
		Bun.gc(true);
		samples.push(`${handled}:${((process.memoryUsage().heapUsed - heap0) / 1048576).toFixed(1)}MB`);
	}
	if (performance.now() - w0 > 600_000) break;
}
const workMs = performance.now() - w0;
Bun.gc(true);
console.log(`[${transport}] worker handled ${handled}/${jobs} in ${workMs.toFixed(0)}ms = ${Math.round(handled / (workMs / 1000))} jobs/s; heap growth samples ${samples.join(' ')}; rss=${(process.memoryUsage().rss / 1048576).toFixed(0)}MB`);
await worker.application.stop({ reason: 'done' });
await producer.application.stop({ reason: 'done' });
const leftover = await redis.send('KEYS', [`${prefix}:*`]);
if (leftover.length) await redis.send('DEL', leftover);
console.log(`cleaned ${leftover.length} keys`);
redis.close();
process.exit(0);
