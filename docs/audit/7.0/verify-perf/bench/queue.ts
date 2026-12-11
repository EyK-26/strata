// PERF-13: one worker, jobs sleeping 20 ms; private Redis 6397, lists and streams transports.
import { RedisClient } from 'bun';
import { Job } from '@getstrata/core/queue';
import { QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { fixture } from './fixture';
const transport = process.argv[2] ?? 'lists'; const jobs = Number(process.argv[3] ?? 200);
let handled = 0;
class SleepJob extends Job<{ n: number }> { static override readonly jobName = 'verify.sleep'; async handle() { await Bun.sleep(20); handled++; } }
process.env.VP_REDIS_URL = 'redis://127.0.0.1:6397';
const app = fixture({ createContextProviders: () => [{ name: 'verify.jobs', register({ container }: any) { container.resolve(QUEUE_JOB_REGISTRY_TOKEN).register(SleepJob.jobName, () => new SleepJob()); } }] });
Object.assign(process.env, { QUEUE_DRIVER: 'redis', REDIS_URL: 'redis://127.0.0.1:6397', APP_KEY_PREFIX: 'strata:audit:verify-perf', QUEUE_REDIS_TRANSPORT: transport });
const raw = new RedisClient('redis://127.0.0.1:6397'); await raw.send('FLUSHDB', []);
const producer = await app.bootstrapApp({ migrate: false, mode: 'command' });
await producer.invoke({ kind: 'command', actor: { kind: 'system', policy: 'bench' } }, ({ database }: any) => database.execute({ text: 'CREATE TABLE IF NOT EXISTS failed_job(id INTEGER PRIMARY KEY,job_name TEXT NOT NULL,job_id TEXT,handoff TEXT,payload TEXT NOT NULL,exception TEXT NOT NULL,failed_at DATETIME NOT NULL)', params: [] }));
for (let i = 0; i < jobs; i++) await producer.queue.dispatch(new SleepJob(), { n: i });
const worker = await app.bootstrapApp({ migrate: false, mode: 'worker' });
const t = performance.now(); void worker.worker.start();
while (handled < jobs && performance.now() - t < 60000) await Bun.sleep(10);
const s = (performance.now() - t) / 1000;
console.log(`[${transport}] one worker, ${handled}/${jobs} jobs of 20 ms in ${s.toFixed(2)}s = ${(handled / s).toFixed(1)} jobs/s (ideal serial 50/s)`);
await raw.send('FLUSHDB', []); process.exit(0);
