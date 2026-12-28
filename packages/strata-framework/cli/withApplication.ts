/** The one way a one-shot command owns an application: boot, work, stop. */
import { stopApplication } from './longCommand.ts';

type Stoppable = { readonly application: Parameters<typeof stopApplication>[0] };

/** Runs `work` on what `boot` returns and stops its application, keeping the failure of both. */
async function withApplication<Booted extends Stoppable, Result>(
	boot: () => Booted | Promise<Booted>,
	work: (booted: Booted) => Result | Promise<Result>,
): Promise<Result> {
	const booted = await boot();

	let value: Result;

	try {
		value = await work(booted);
	} catch (error) {
		try {
			await stopApplication(booted.application);
		} catch (stopError) {
			throw new AggregateError([error, stopError], 'Command and application shutdown failed.', {
				cause: error,
			});
		}

		throw error;
	}

	await stopApplication(booted.application);

	return value;
}

export { withApplication };
