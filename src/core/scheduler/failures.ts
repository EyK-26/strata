/** One task name per original error, including secondary release failures. */
class SchedulerRunError extends AggregateError {
	declare readonly failedTasks: readonly string[];
	constructor(errors: unknown[], names: string[]) {
		super(errors, `Scheduled tasks failed: ${[...new Set(names)].join(', ')}.`);
		const failedTasks = Object.freeze(names);

		Object.defineProperty(this, 'failedTasks', { value: failedTasks });
		taskNames.set(this, failedTasks);
	}
}

// A public cron callback may throw any value. Only expose metadata for errors
// produced here, never a lookalike property supplied by application code.
const taskNames = new WeakMap<Error, readonly string[]>();

function failedTaskNames(error: unknown): readonly string[] | undefined {
	const names = Error.isError(error) ? taskNames.get(error) : undefined;

	return names?.every((name) => typeof name === 'string') ? names : undefined;
}

export { failedTaskNames, SchedulerRunError };
