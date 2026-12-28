import { appLogger } from '../logging/logger';
import { failureDiagnostics } from '../logging/transportErrorCodes';

const WARNING_INTERVAL_MS = 30_000;

/**
 * What a process knows of the outages of one store. The log gets a warning when an outage starts,
 * the same one again while it lasts, and a line once the store answers. Whatever happens, no two
 * warnings come within one interval; an outage that got none also ends without a line.
 */
class Outages {
	/** Outages so far. */
	count = 0;
	/** Failures since the store last answered. */
	failures = 0;
	private lastWarning = -Infinity;
	private reported = false;

	/** `store` begins each line. */
	constructor(private readonly store: string) {}

	/** The store did not answer, or refused for a time. */
	failed(error: unknown): void {
		if (this.failures++ === 0) {
			this.count++;
		}

		const now = performance.now();

		if (now - this.lastWarning >= WARNING_INTERVAL_MS) {
			this.lastWarning = now;
			this.reported = true;
			appLogger.warn(`${this.store} is unavailable`, {
				outages: this.count,
				...failureDiagnostics(error),
			});
		}
	}

	/** The store answered. */
	answered(): void {
		this.failures = 0;

		if (this.reported) {
			this.reported = false;
			appLogger.warn(`${this.store} is available again`, { outages: this.count });
		}
	}
}

export { Outages };
