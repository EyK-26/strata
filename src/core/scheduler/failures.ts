type TaskDiagnostic = {
	taskName: string;
	stage: string;
	errorName: string;
	codes: string[];
};

/** One task name per original error, including secondary release failures. */
class SchedulerRunError extends AggregateError {
	declare readonly failedTasks: readonly string[];
	/** What `schedule:run` prints of each failure. Not enumerable, like the names. */
	declare readonly diagnostics: readonly TaskDiagnostic[];
	constructor(errors: unknown[], names: string[], diagnostics: TaskDiagnostic[]) {
		super(errors, `Scheduled tasks failed: ${[...new Set(names)].join(', ')}.`);
		Object.defineProperties(this, {
			failedTasks: { value: Object.freeze(names) },
			diagnostics: { value: Object.freeze(diagnostics) },
		});
	}
}

export type { TaskDiagnostic };
export { SchedulerRunError };
