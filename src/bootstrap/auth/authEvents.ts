import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import type { AuthEvents } from '@getstrata/core/security/securityEvents';

/** Successful state changes are reported only after their currently selected transaction commits. */
export function recordAuthEventAfterCommit(
	database: SelectedSession,
	events: AuthEvents,
	...event: Parameters<AuthEvents['record']>
): void {
	const record = () => events.record(...event);

	try {
		if ('afterCommit' in database) {
			database.afterCommit(record);
		} else {
			record();
		}
	} catch {
		// Event registration must not turn a successful authentication operation into an error.
	}
}
