import { compileCronExpression, isCronDue } from './cronMatch';

function parseScheduleExpression(expression: string, from: Date = new Date()): Date | null {
	return Bun.cron.parse(expression, from);
}

/**
 * Whether the expression is due in the minute that contains `now`, on the process time
 * zone's wall clock. Daylight-saving transitions follow `isCronDue`: a fixed-time task runs
 * once when its wall-clock time is skipped or repeated.
 */
function isScheduleExpressionDue(expression: string, now = new Date()): boolean {
	const timestamp = now.getTime();

	if (!Number.isFinite(timestamp)) {
		return false;
	}

	return isCronDue(compileCronExpression(expression), Math.floor(timestamp / 60_000) * 60_000);
}

function assertScheduleExpression(expression: string): void {
	try {
		compileCronExpression(expression);

		const next = parseScheduleExpression(expression);

		if (!(next instanceof Date) || Number.isNaN(next.getTime())) {
			throw new Error('unparsable');
		}
	} catch {
		throw new Error(`Unsupported schedule expression "${expression}".`);
	}
}

export { assertScheduleExpression, isScheduleExpressionDue };
