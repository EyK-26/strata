type TaskDiagnostic = {
	taskName: string;
	coordination: string;
	stage: string;
	errorName: string;
	codes: string[];
};

const reports = new WeakMap<Error, TaskDiagnostic[]>();

function schedulerFailures(error: unknown): readonly TaskDiagnostic[] | undefined {
	return Error.isError(error) ? reports.get(error) : undefined;
}

function failedSchedule(
	errors: unknown[],
	names: string[],
	diagnostics: TaskDiagnostic[],
): SchedulerRunError {
	const error = new SchedulerRunError(errors, names);

	reports.set(error, diagnostics);

	return error;
}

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

export type { TaskDiagnostic };
export { failedTaskNames, SchedulerRunError, schedulerFailures, failedSchedule };
