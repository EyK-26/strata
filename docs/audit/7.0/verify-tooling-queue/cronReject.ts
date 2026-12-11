// What Bun does with a rejected in-process cron callback (registerInProcessScheduleRunner awaits run()).
import { registerInProcessScheduleRunner } from '/home/user/strata/src/core/scheduler/osCron';
import { runDueScheduledTasks, Schedule } from '/home/user/strata/src/core/scheduler/schedule';
const ran: string[] = [];
const schedule = new Schedule()
	.command('* * * * *', 'a-fails', () => { ran.push('a'); throw new Error('task a failed'); })
	.command('* * * * *', 'b-after', () => { ran.push('b'); });
// Direct run: does b run after a throws?
try { await runDueScheduledTasks(schedule, new Date(), { coordination: 'single-runner' }); }
catch (e) { console.log('direct run rejected:', (e as Error).message); }
console.log('tasks run in that tick:', ran);

const job = registerInProcessScheduleRunner(async () => {
	console.log('cron tick at', new Date().toISOString());
	await runDueScheduledTasks(new Schedule().command('* * * * *', 'x', () => { throw new Error('cron task failed'); }), new Date(), { coordination: 'single-runner' });
});
job.ref();
setTimeout(() => { console.log('process still alive after tick'); process.exit(0); }, 64_000);
