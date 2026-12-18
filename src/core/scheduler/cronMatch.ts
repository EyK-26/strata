/**
 * Matches five-field cron expressions (Bun.cron syntax) against wall-clock minutes, so
 * the scheduler decides what is due itself and can define what happens when daylight
 * saving time skips or repeats wall-clock minutes.
 */

type WallClock = {
	readonly year: number;
	/** 1-12. */
	readonly month: number;
	readonly day: number;
	readonly hour: number;
	readonly minute: number;
	/** 0 (Sunday) to 6. */
	readonly weekday: number;
};

type CronMatcher = {
	readonly minute: ReadonlySet<number>;
	readonly hour: ReadonlySet<number>;
	readonly day: ReadonlySet<number>;
	readonly month: ReadonlySet<number>;
	readonly weekday: ReadonlySet<number>;
	/** Both day fields are restricted, so either one may match (standard cron). */
	readonly eitherDay: boolean;
	/**
	 * Neither the minute nor the hour field starts with `*`: the task runs at fixed wall-clock
	 * times rather than at an interval, and gets the daylight-saving adjustments.
	 */
	readonly fixedTime: boolean;
};

const NICKNAMES: Readonly<Record<string, string>> = {
	'@yearly': '0 0 1 1 *',
	'@annually': '0 0 1 1 *',
	'@monthly': '0 0 1 * *',
	'@weekly': '0 0 * * 0',
	'@daily': '0 0 * * *',
	'@midnight': '0 0 * * *',
	'@hourly': '0 * * * *',
};

const MONTH_NAMES = [
	'january',
	'february',
	'march',
	'april',
	'may',
	'june',
	'july',
	'august',
	'september',
	'october',
	'november',
	'december',
];

const WEEKDAY_NAMES = [
	'sunday',
	'monday',
	'tuesday',
	'wednesday',
	'thursday',
	'friday',
	'saturday',
];

/** Three-letter and full names, as Bun.cron accepts them, to their numbers. */
function names(list: readonly string[], first: number): ReadonlyMap<string, number> {
	return new Map(
		list.flatMap((name, index) => [
			[name.slice(0, 3), index + first],
			[name, index + first],
		]),
	);
}

const MONTHS = names(MONTH_NAMES, 1);

const WEEKDAYS = names(WEEKDAY_NAMES, 0);

function invalid(): never {
	throw new SyntaxError('Unsupported cron expression.');
}

function value(
	token: string,
	min: number,
	max: number,
	named?: ReadonlyMap<string, number>,
): number {
	const parsed = /^\d+$/.test(token) ? Number(token) : named?.get(token.toLowerCase());

	if (parsed === undefined || parsed < min || parsed > max) {
		invalid();
	}

	return parsed;
}

function field(
	text: string,
	min: number,
	max: number,
	named?: ReadonlyMap<string, number>,
): Set<number> {
	const values = new Set<number>();

	for (const part of text.split(',')) {
		const [range = '', stepText, ...extra] = part.split('/');

		if (extra.length > 0 || (stepText !== undefined && !/^\d+$/.test(stepText))) {
			invalid();
		}

		const step = stepText === undefined ? 1 : Number(stepText);

		if (step < 1) {
			invalid();
		}

		let low: number;

		let high: number;

		if (range === '*') {
			low = min;
			high = max;
		} else if (range.includes('-')) {
			const [from = '', to = '', ...more] = range.split('-');

			if (more.length > 0) {
				invalid();
			}

			low = value(from, min, max, named);
			high = value(to, min, max, named);

			if (low > high) {
				invalid();
			}
		} else {
			low = value(range, min, max, named);
			high = stepText === undefined ? low : max;
		}

		for (let current = low; current <= high; current += step) {
			values.add(current);
		}
	}

	return values;
}

/** Parses an expression; throws a SyntaxError for syntax the scheduler cannot match. */
function compileCronExpression(expression: string): CronMatcher {
	const trimmed = expression.trim();

	const fields = (NICKNAMES[trimmed.toLowerCase()] ?? trimmed).split(/\s+/);

	if (fields.length !== 5) {
		invalid();
	}

	const [minute = '', hour = '', day = '', month = '', weekday = ''] = fields;

	const weekdays = field(weekday, 0, 7, WEEKDAYS);

	if (weekdays.has(7)) {
		weekdays.delete(7);
		weekdays.add(0);
	}

	return {
		minute: field(minute, 0, 59),
		hour: field(hour, 0, 23),
		day: field(day, 1, 31),
		month: field(month, 1, 12, MONTHS),
		weekday: weekdays,
		eitherDay: day !== '*' && weekday !== '*',
		fixedTime: !minute.startsWith('*') && !hour.startsWith('*'),
	};
}

function matchesWallClock(matcher: CronMatcher, wall: WallClock): boolean {
	if (
		!matcher.minute.has(wall.minute) ||
		!matcher.hour.has(wall.hour) ||
		!matcher.month.has(wall.month)
	) {
		return false;
	}

	const day = matcher.day.has(wall.day);

	const weekday = matcher.weekday.has(wall.weekday);

	return matcher.eitherDay ? day || weekday : day && weekday;
}

/** The wall clock of an instant in the process time zone, which Bun.cron also uses. */
function localWallClock(instant: number): WallClock {
	const date = new Date(instant);

	return {
		year: date.getFullYear(),
		month: date.getMonth() + 1,
		day: date.getDate(),
		hour: date.getHours(),
		minute: date.getMinutes(),
		weekday: date.getDay(),
	};
}

/** Wall-clock arithmetic, ignoring time zones: the minute `minutes` before `wall`. */
function wallClockBefore(wall: WallClock, minutes: number): WallClock {
	const date = new Date(
		Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute) - minutes * 60_000,
	);

	return {
		year: date.getUTCFullYear(),
		month: date.getUTCMonth() + 1,
		day: date.getUTCDate(),
		hour: date.getUTCHours(),
		minute: date.getUTCMinutes(),
		weekday: date.getUTCDay(),
	};
}

function sameWallClock(left: WallClock, right: WallClock): boolean {
	return (
		left.year === right.year &&
		left.month === right.month &&
		left.day === right.day &&
		left.hour === right.hour &&
		left.minute === right.minute
	);
}

/** Minutes east of UTC at an instant, in the process time zone. */
function utcOffsetMinutes(instant: number): number {
	return -new Date(instant).getTimezoneOffset();
}

/** Longer than any daylight-saving shift, shorter than the time between two of them. */
const SHIFT_LOOKBACK_MS = 3 * 3_600_000;

/**
 * Whether a task is due in the minute that starts at `minuteStart`, in the process time zone.
 *
 * - Ordinary minutes: the expression matches the wall-clock minute.
 * - When the clock goes back, the repeated wall-clock minutes run fixed-time tasks only the
 *   first time; interval tasks (minute or hour field starting with `*`) run in both passes,
 *   because real time has passed.
 * - When the clock goes forward, the first minute after the jump also runs the fixed-time
 *   tasks of the skipped wall-clock minutes, once; interval tasks just continue.
 */
function isCronDue(matcher: CronMatcher, minuteStart: number): boolean {
	const wall = localWallClock(minuteStart);

	const offset = utcOffsetMinutes(minuteStart);

	const repeatedAfter = utcOffsetMinutes(minuteStart - SHIFT_LOOKBACK_MS) - offset;

	if (
		repeatedAfter > 0 &&
		sameWallClock(localWallClock(minuteStart - repeatedAfter * 60_000), wall)
	) {
		return !matcher.fixedTime && matchesWallClock(matcher, wall);
	}

	if (matchesWallClock(matcher, wall)) {
		return true;
	}

	const skipped = matcher.fixedTime ? offset - utcOffsetMinutes(minuteStart - 60_000) : 0;

	for (let minutes = 1; minutes <= skipped; minutes++) {
		if (matchesWallClock(matcher, wallClockBefore(wall, minutes))) {
			return true;
		}
	}

	return false;
}

export type { CronMatcher, WallClock };
export { compileCronExpression, isCronDue, localWallClock, matchesWallClock };
