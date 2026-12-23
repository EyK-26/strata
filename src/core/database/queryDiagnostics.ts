import { AsyncLocalStorage } from 'node:async_hooks';

type QueryScope = {
	observe?: (text: string) => void;
	blockImplicit?: boolean;
};

type Work<T> = () => T | Promise<T>;

// Lazily allocated. An ordinary query outside a checked callback needs no
// async context read, query normalization, timer, observer array or hashing.
let contexts: AsyncLocalStorage<readonly QueryScope[]> | undefined;

let active = 0;

function scopes() {
	return active ? contexts?.getStore() : undefined;
}

async function checked<T>(scope: QueryScope, work: Work<T>): Promise<T> {
	contexts ??= new AsyncLocalStorage<readonly QueryScope[]>();

	const parent = scopes() ?? [];

	active++;
	try {
		return await contexts.run([...parent, scope], async () => await work());
	} finally {
		active--;
		// Do not retain a closed scope's observer or restrictions from a detached child.
		scope.observe = undefined;
		scope.blockImplicit = false;
	}
}

export function recordDatabaseQuery(text: string): void {
	const observers = scopes();

	if (observers) {
		for (const scope of observers) {
			scope.observe?.(text);
		}
	}
}

export function implicitLoadBlocked(): boolean {
	return scopes()?.some((scope) => scope.blockImplicit) ?? false;
}

export function preventLazyLoading<T>(work: Work<T>): Promise<T> {
	return checked({ blockImplicit: true }, work);
}

export async function expectsDatabaseQueryCount<T>(expected: number, work: Work<T>): Promise<T> {
	if (!Number.isSafeInteger(expected) || expected < 0) {
		throw new RangeError('Query count must be a non-negative integer.');
	}

	let count = 0;

	const result = await checked(
		{
			observe() {
				count++;
			},
		},
		work,
	);

	if (count !== expected) {
		throw new Error(`Expected ${expected} database queries, received ${count}.`);
	}

	return result;
}

/** Diagnostic only. Compare parameterized SELECT shapes without inspecting bindings or exposing SQL. */
export async function detectNPlusOne<T>(work: Work<T>, threshold = 3): Promise<T> {
	if (!Number.isSafeInteger(threshold) || threshold < 2) {
		throw new RangeError('The repeated query threshold must be at least two.');
	}

	const seen = new Map<string, number>();

	let repeated = false;

	const result = await checked(
		{
			observe(text) {
				if (repeated || !/^\s*SELECT\b/i.test(text)) {
					return;
				}

				if (!seen.has(text) && seen.size === 1024) {
					return;
				}

				const count = (seen.get(text) ?? 0) + 1;

				seen.set(text, count);
				repeated = count >= threshold;
			},
		},
		work,
	);

	if (repeated) {
		throw new Error(
			`Potential N+1 query. A SELECT repeated at least ${threshold} times. Check eager loading or use a set query.`,
		);
	}

	return result;
}
