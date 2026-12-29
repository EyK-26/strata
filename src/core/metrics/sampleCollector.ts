import type {
	ReadOnlyObservation,
	ReadOnlyObservationExecutor,
} from '../database/ownedReadOnlyObservation';

interface SampleOptions {
	/** The read-only session of the application that a scrape reads through. */
	readonly observeReadOnly: ReadOnlyObservation;
	/** How long a scrape waits for the numbers, 1 to 5000; 1000 when omitted. */
	readonly timeoutMs?: number;
	/** The most rows one number counts, 1 to 1000; 500 when omitted. */
	readonly sampleLimit?: number;
}

interface SampleCollector<T> {
	collect(): Promise<T>;
	/** Stops new collections and waits for the transaction of the last one to settle. */
	close(): Promise<void>;
}

function within(option: string, value: number, maximum: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
		throw new TypeError(`${option} must be a whole number from 1 to ${maximum}.`);
	}

	return value;
}

/** Numbers of the `metrics` option `name`, from one bounded read of a table at a time. */
function createSampleCollector<T>(
	name: 'outbox' | 'failedJobs',
	options: SampleOptions,
	read: (database: ReadOnlyObservationExecutor, sampleLimit: number) => Promise<T>,
): SampleCollector<T> {
	const { observeReadOnly } = options;

	const timeoutMs = within(`metrics.${name}.timeoutMs`, options.timeoutMs ?? 1000, 5000);

	const sampleLimit = within(`metrics.${name}.sampleLimit`, options.sampleLimit ?? 500, 1000);

	let active: Promise<T> | undefined;

	let closed = false;

	return {
		async collect() {
			if (closed || active) {
				throw new Error(`The ${name} collection is ${closed ? 'closed' : 'still settling'}.`);
			}

			const work = observeReadOnly(timeoutMs, (database) => read(database, sampleLimit));

			active = work;

			const settled = () => {
				active = undefined;
			};

			void work.then(settled, settled);

			const late = Promise.withResolvers<never>();

			const timer = setTimeout(
				() => late.reject(new Error(`The ${name} collection timed out.`)),
				timeoutMs,
			);

			// A read that does not end in time goes on settling after its scrape was answered.
			try {
				return await Promise.race([work, late.promise]);
			} finally {
				clearTimeout(timer);
			}
		},
		async close() {
			closed = true;
			await active?.catch(() => {});
		},
	};
}

export type { SampleCollector, SampleOptions };
export { createSampleCollector };
