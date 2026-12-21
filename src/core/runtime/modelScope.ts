import { AsyncLocalStorage } from 'node:async_hooks';

import type { SelectedSession } from '../contracts/persistence';

import { leasedOperation } from './applicationPromises';

interface Selection {
	session: SelectedSession | undefined;
}

const suppressed = Symbol('suppressed model scope');

// A selection carries an existing capability. Its owner still decides whether it is live.
const selections = new AsyncLocalStorage<Selection | typeof suppressed | undefined>();

export function selectedModelSession(): SelectedSession | undefined {
	const selection = selections.getStore();

	return selection === suppressed ? undefined : selection?.session;
}

export function modelScopeSuppressed(): boolean {
	return selections.getStore() === suppressed;
}

export function withoutModelScope<T>(work: () => T): T {
	return selections.getStore() ? selections.run(undefined, work) : work();
}

export function suppressModelScope<T>(work: () => T): T {
	return selections.run(suppressed, work);
}

/** Native delivery may enter with a different async context than its registration. */
export function bindModelScope<A extends readonly unknown[], T>(work: (...args: A) => T) {
	const selection = selections.getStore();

	return (...args: A): T => selections.run(selection, () => work(...args));
}

export function withModelScope<T>(
	session: SelectedSession,
	work: () => T | Promise<T>,
): Promise<T> {
	const selection: Selection = { session };

	const invocation = leasedOperation(work, () => {
		// Detached callbacks may still carry this frame while the caller remains active.
		selection.session = undefined;
	});

	selections.run(selection, invocation.invoke);

	return invocation.promise;
}
