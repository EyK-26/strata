/** Source-private ownership receipts for framework constructors; no public state branding. */
const states = new WeakSet<object>();

const constructors = new WeakSet<object>();

const transfers = new WeakSet<object>();

function builtinModelConstructor<F extends object>(construct: F): F {
	constructors.add(construct);

	return construct;
}

function withHydrationState<T>(state: object, work: () => T): T {
	states.add(state);
	try {
		return work();
	} finally {
		states.delete(state);
	}
}

function constructHydratedModel<T>(construct: object, state: object, work: () => T): T {
	if (!constructors.has(construct) || !states.has(state)) {
		return work();
	}

	transfers.add(state);
	try {
		return work();
	} finally {
		transfers.delete(state);
	}
}

function takeHydrationState(state: object): boolean {
	return transfers.delete(state);
}

export { builtinModelConstructor, constructHydratedModel, takeHydrationState, withHydrationState };
