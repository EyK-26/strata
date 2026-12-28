/** The two forms a day and a moment are written in, shared by the rules and the models. */

function trimmed(value: unknown): string | undefined {
	return typeof value === 'string' ? value.trim() : undefined;
}

/** `day` is the date `text` states, and in a year PostgreSQL accepts: it has no year zero. */
function isCalendarDay(day: Date, text: string): boolean {
	return day.toISOString().startsWith(text) && !text.startsWith('0000');
}

/** The instant falls in the years 0001 to 9999 UTC, which every reader of the column can take. */
function isStorableInstant(text: string): boolean {
	const year = new Date(text).getUTCFullYear();

	return year >= 1 && year <= 9999;
}

type DateForm = Readonly<{
	description: string;
	parse: (value: unknown) => string | undefined;
}>;

/** What `date()` accepts. A model takes the same strings for its `date` fields. */
const ISO_DATE: DateForm = {
	description: 'a valid ISO date (YYYY-MM-DD)',
	parse(value) {
		const text = trimmed(value);

		if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
			return undefined;
		}

		const date = new Date(`${text}T00:00:00Z`);

		return Number.isFinite(date.getTime()) && isCalendarDay(date, text) ? text : undefined;
	},
};

/** ISO 8601 with a time zone: without one, the instant depends on where it is read. */
const ISO_DATE_TIME: DateForm = {
	description: 'an ISO 8601 date and time with a time zone',
	parse(value) {
		const text = trimmed(value);

		const match =
			text &&
			/^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.exec(
				text,
			);

		const day = match && new Date(`${match[1]}T00:00:00Z`);

		return day &&
			Number.isFinite(day.getTime()) &&
			isCalendarDay(day, match[1] ?? '') &&
			isStorableInstant(text)
			? text
			: undefined;
	},
};

/** The moment a date or a timestamp states, a date being its midnight in UTC. */
function instant(value: unknown): number | undefined {
	const day = ISO_DATE.parse(value);

	const text = day === undefined ? ISO_DATE_TIME.parse(value) : `${day}T00:00:00Z`;

	return text === undefined ? undefined : Date.parse(text);
}

export { instant, ISO_DATE, ISO_DATE_TIME, trimmed };
