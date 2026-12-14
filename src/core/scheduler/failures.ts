/** One task name per original error, including secondary release failures. */
type SchedulerRunError = AggregateError & {
	readonly failedTasks: readonly string[];
};

// A public cron callback may throw any value. Only expose metadata for errors
// produced here, never a lookalike property supplied by application code.
const taskNames = new WeakMap<Error, readonly string[]>();

function schedulerRunError(errors: unknown[], names: string[]): SchedulerRunError {
	const error = new AggregateError(errors, 'Scheduled tasks failed.') as SchedulerRunError;

	const failedTasks = Object.freeze(names);

	Object.defineProperty(error, 'failedTasks', { value: failedTasks });
	taskNames.set(error, failedTasks);

	return error;
}

function failedTaskNames(error: unknown): readonly string[] | undefined {
	const names = Error.isError(error) ? taskNames.get(error) : undefined;

	return names?.every((name) => typeof name === 'string') ? names : undefined;
}

export type { SchedulerRunError };
export { failedTaskNames, schedulerRunError };
