/** Longer than any forward clock change. */
const CLOCK_CHANGE_MS = 3 * 3_600_000;

/**
 * The first minute after `after` at which the expression is due, on the process time zone's
 * wall clock, as Bun.cron reads it: a time that a forward clock change skips is due that much
 * later, once.
 */
function nextScheduleRun(expression: string, after: Date): Date | null {
	const time = after.getTime();

	// Bun.cron finds a skipped time only when asked from before the change.
	const from =
		new Date(time - CLOCK_CHANGE_MS).getTimezoneOffset() > after.getTimezoneOffset()
			? new Date(time - CLOCK_CHANGE_MS)
			: after;

	let next = Bun.cron.parse(expression, from);

	while (next && next.getTime() <= time) {
		next = Bun.cron.parse(expression, next);
	}

	return next;
}

/** Whether the expression is due in the minute that contains `now`. */
function isScheduleExpressionDue(expression: string, now = new Date()): boolean {
	const minute = Math.floor(now.getTime() / 60_000) * 60_000;

	return (
		Number.isFinite(minute) &&
		nextScheduleRun(expression, new Date(minute - 1))?.getTime() === minute
	);
}

/** Refuses at registration what would never run or is not a cron expression. */
function assertScheduleExpression(expression: string): void {
	const unsupported = () => new Error(`Unsupported schedule expression "${expression}".`);

	// Bun.cron reads a signed number and a digit separator, which no cron expression holds.
	if (/[+_]|(?:^|[\s,/-])-/.test(expression)) {
		throw unsupported();
	}

	let next: Date | null;

	try {
		next = Bun.cron.parse(expression);
	} catch {
		throw unsupported();
	}

	if (!next) {
		throw unsupported();
	}
}

export { assertScheduleExpression, isScheduleExpressionDue, nextScheduleRun };
