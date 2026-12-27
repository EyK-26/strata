import type { OwnedScheduledRuns } from '#bootstrap/schedule';

/** Claims that always succeed, for tests of what a run does around them. */
export function stubRuns(overrides: Partial<OwnedScheduledRuns> = {}): OwnedScheduledRuns {
	return {
		claim: async (task, due) => ({ task, occurrence: due[0] as number, token: 'stub' }),
		renew: async () => true,
		finish: async () => true,
		release: async () => {},
		now: async () => new Date(),
		close: async () => {},
		...overrides,
	};
}
