import { AsyncLocalStorage } from 'node:async_hooks';

import type { SelectedSession } from '../contracts/persistence';

interface Selection {
	session: SelectedSession | undefined;
}

// A selection carries an existing capability. Its owner still decides whether it is live.
const selections = new AsyncLocalStorage<Selection | undefined>();

export function selectedModelSession(): SelectedSession | undefined {
	return selections.getStore()?.session;
}

export function withoutModelScope<T>(work: () => T): T {
	return selections.getStore() ? selections.run(undefined, work) : work();
}

export function withModelScope<T>(
	session: SelectedSession,
	work: () => T | Promise<T>,
): Promise<T> {
	const selection: Selection = { session };

	return selections.run(selection, async () => {
		try {
			return await work();
		} finally {
			// Detached callbacks may still carry this frame while the caller remains active.
			selection.session = undefined;
		}
	});
}
