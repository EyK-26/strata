import { SQL } from 'bun';

import { createScheduledRuns, runDueScheduledTasks, Schedule } from '#core/scheduler/schedule';

const [url, date, mode] = process.argv.slice(2);
if (!url || !date || !mode) throw new Error('Missing scheduler worker configuration.');
const claims = new SQL({ url, max: 1 });
const effects = new SQL({ url, max: 1 });
const schedule = new Schedule().command(
	'* * * * *',
	'effect',
	async ({ signal, assertOwnership }) => {
		if (mode === 'replay') await assertOwnership();
		await effects.unsafe('INSERT INTO effects DEFAULT VALUES');
		if (mode === 'hold')
			await new Promise<void>((resolve) =>
				signal.addEventListener('abort', () => resolve(), { once: true }),
			);
		else if (mode === 'once') await Bun.sleep(900);
	},
);
try {
	const completed = await runDueScheduledTasks(schedule, new Date(date), {
		runs: createScheduledRuns((text, params) => claims.unsafe(text, [...params])),
		leaseMs: 600,
	});
	console.log(JSON.stringify({ completed }));
} finally {
	await claims.close();
	await effects.close();
}
