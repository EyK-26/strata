import assert from 'node:assert/strict';

import type { EventDispatcher } from '@getstrata/core/events';
import type { QueueDispatcher } from '@getstrata/core/queue';
import type { Storage } from '@getstrata/core/storage/storage';

import { createMailRecorder, type RecordedMail } from './mail';

export function fakeMail() {
	const recorder = createMailRecorder();

	return {
		...recorder,
		assertSent(matches: (message: RecordedMail) => boolean) {
			assert.ok(recorder.sent().some(matches), 'Expected a matching message.');
		},
	};
}

export function fakeQueue() {
	const calls: { job: object; payload: unknown }[] = [];

	const driver: QueueDispatcher = {
		async dispatch(job, payload) {
			calls.push({ job, payload: structuredClone(payload) });
		},
	};

	return {
		driver,
		assertPushed(job: object, payload?: object) {
			const found = calls.filter((call) => call.job === job);

			assert.ok(found.length, 'Expected a matching job.');

			if (payload !== undefined) {
				assert.ok(
					found.some((call) => Bun.deepEquals(call.payload, payload, true)),
					'No matching payload.',
				);
			}
		},
	};
}

export function fakeEvents() {
	const calls = new Map<string, unknown[]>();

	const driver: EventDispatcher = {
		async dispatch(event, payload, signal) {
			signal?.throwIfAborted();
			const values = calls.get(event) ?? [];

			values.push(structuredClone(payload));
			calls.set(event, values);
		},
	};

	return {
		driver,
		assertDispatched(name: string, payload?: unknown) {
			assert.ok(
				calls
					.get(name)
					?.some((value) => payload === undefined || Bun.deepEquals(value, payload, true)),
				`Expected event "${name}".`,
			);
		},
	};
}

export function fakeStorage() {
	const files = new Map<string, Uint8Array>();

	const driver: Storage = {
		async get(key, options) {
			options?.signal?.throwIfAborted();

			return files.get(key)?.slice() ?? null;
		},
		async exists(key, options) {
			options?.signal?.throwIfAborted();

			return files.has(key);
		},
		async delete(key, options) {
			options?.signal?.throwIfAborted();
			files.delete(key);
		},
		async put(key, value, options) {
			options?.signal?.throwIfAborted();
			files.set(
				key,
				typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value),
			);

			return key;
		},
	};

	return {
		driver,
		assertExists(key: string) {
			assert.ok(files.has(key), `Missing storage key "${key}".`);
		},
	};
}
