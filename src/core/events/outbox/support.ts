import type { SelectedSession } from '../../contracts/persistence';
import { canRetryPostgresFailure as retryable } from '../../database/errors';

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

	return clockMilliseconds(row?.now_ms);
}

function clockMilliseconds(value: unknown): number {
	const now = Number(value);

	if (!Number.isSafeInteger(now)) {
		throw new Error('Database did not return a valid outbox clock.');
	}

	return now;
}

function ownField(value: object, key: string): unknown {
	const field = Object.getOwnPropertyDescriptor(value, key);

	if (!field || !('value' in field)) {
		throw new TypeError('Outbox metadata requires own data fields.');
	}

	return field.value;
}

/** Match private flow declarations after capturing the listener callback for this boot. */
export const listenerSources = new WeakMap<DurableListener, object>();

function listenerSnapshot(listeners: readonly DurableListener[]): readonly DurableListener[] {
	if (!Array.isArray(listeners)) {
		throw new TypeError('Durable listeners must be an array.');
	}

	const names = new Set<string>();

	return Object.freeze(
		Array.from({ length: listeners.length }, (_, index) => {
			const listener = ownField(listeners, String(index));

			if (!listener || typeof listener !== 'object') {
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

			const captured = Object.freeze({
				name,
				event,
				handle: (
					event: DurableEvent,
					context: Parameters<DurableListener['handle']>[1],
					execution: Parameters<DurableListener['handle']>[2],
				): Promise<void> => callback.call(listener, event, context, execution),
			});

			listenerSources.set(captured, listener);

			return captured;
		}),
	);
}

export {
	clock,
	clockMilliseconds,
	identifier,
	listenerSnapshot,
	ownField,
	placeholders,
	positiveInteger,
	rejected,
	retryable,
	sql,
};
