import { PersistenceError } from '@getstrata/core/database/errors';

import type { SelectedSession } from '../../contracts/persistence';

import type { DurableEvent, DurableListener } from './types';

function positiveInteger(value: unknown, name: string): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive integer.`);
	}

	return value;
}

function identifier(value: unknown, max: number): string {
	if (typeof value !== 'string' || !value || value.length > max || !/^[\w.:-]+$/.test(value)) {
		throw new Error('Invalid durable event/listener identifier.');
	}

	return value;
}

function rejected<T>(error: unknown): Promise<T> {
	const promise = Promise.reject<T>(error);

	void promise.catch(() => {});

	return promise;
}

function placeholders(selected: SelectedSession, count: number): string[] {
	return Array.from({ length: count }, (_, index) => selected.dialect.placeholder(index + 1));
}

function sql<Row>(
	selected: SelectedSession,
	text: string,
	params: readonly unknown[] = [],
): Promise<readonly Row[]> {
	return selected.execute<Row>({ text, params });
}

async function clock(selected: SelectedSession): Promise<number> {
	const [row] = await sql<{ now_ms: number }>(
		selected,
		`SELECT ${selected.dialect.epochMillisecondsExpression()} AS now_ms`,
	);

	const now = Number(row?.now_ms);

	if (!Number.isSafeInteger(now)) {
		throw new Error('Database did not return a valid outbox clock.');
	}

	return now;
}

function retryable(error: unknown): boolean {
	const seen = new Set<unknown>();

	while (error instanceof PersistenceError) {
		if (seen.has(error) || error.data === 'unknown' || error.data === 'committed') {
			return false;
		}

		seen.add(error);
		error = error.cause;
	}

	if (!error || typeof error !== 'object' || error instanceof AggregateError) {
		return false;
	}

	const errno = 'errno' in error ? error.errno : undefined;

	return ['40001', '40P01', '1213'].includes(
		String(errno ?? ('code' in error ? error.code : undefined)),
	);
}

function originTenantId(tenant: unknown): number | null {
	if (tenant === undefined || tenant === null) {
		return null;
	}

	const id =
		(typeof tenant === 'object' || typeof tenant === 'function') && 'id' in tenant
			? tenant.id
			: undefined;

	if (typeof id !== 'number') {
		throw new Error('Invalid immutable execution tenant.');
	}

	return positiveInteger(id, 'tenantId');
}

function ownField(value: unknown, key: string): unknown {
	if (!value || typeof value !== 'object') {
		throw new TypeError('Invalid outbox declaration.');
	}

	const field = Object.getOwnPropertyDescriptor(value, key);

	if (!field || !('value' in field)) {
		throw new TypeError('Outbox metadata requires own data fields.');
	}

	return field.value;
}

function listenerSnapshot(listeners: readonly DurableListener[]): readonly DurableListener[] {
	if (!Array.isArray(listeners)) {
		throw new TypeError('Durable listeners must be an array.');
	}

	const names = new Set<string>();

	return Object.freeze(
		Array.from({ length: listeners.length }, (_, index) => {
			const listener = ownField(listeners, String(index));

			if (!listener || typeof listener !== 'object') {
				// Same rejection ownField() applies to the listener's own fields below.
				throw new TypeError('Invalid outbox declaration.');
			}

			const name = identifier(ownField(listener, 'name'), 128);

			const event = identifier(ownField(listener, 'event'), 128);

			if (names.has(name)) {
				throw new Error('Durable listener names must be unique.');
			}

			names.add(name);
			let current: object | null = listener;

			let handle: unknown;

			while (current) {
				const descriptor = Object.getOwnPropertyDescriptor(current, 'handle');

				if (descriptor) {
					if (!('value' in descriptor)) {
						throw new TypeError('Listener accessors are unsupported.');
					}

					handle = descriptor.value;
					break;
				}

				current = Object.getPrototypeOf(current);
			}

			if (typeof handle !== 'function') {
				throw new TypeError('Durable listener requires handle().');
			}

			const callback = handle;

			return Object.freeze({
				name,
				event,
				handle: (
					event: DurableEvent,
					context: Parameters<DurableListener['handle']>[1],
				): Promise<void> => callback.call(listener, event, context),
			});
		}),
	);
}

export {
	clock,
	identifier,
	listenerSnapshot,
	originTenantId,
	ownField,
	placeholders,
	positiveInteger,
	rejected,
	retryable,
	sql,
};
