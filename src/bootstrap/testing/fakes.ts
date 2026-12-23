import assert from 'node:assert/strict';

import type { EventDispatcher } from '@getstrata/core/events';
import { type QueueDispatcher, snapshotQueuePayload } from '@getstrata/core/queue';
import type { Storage } from '@getstrata/core/storage/storage';

import { createMailRecorder, type RecordedMail } from './mail';

/** A job class, which matches its instances and subclasses. */
type JobClass = abstract new (...args: never[]) => object;

/** An expected value compared deeply, or a predicate over the recorded one. */
type Expected = object | string | number | boolean | null | ((actual: never) => boolean);

function matches(actual: unknown, expected: Expected | undefined): boolean {
	return expected === undefined
		? true
		: typeof expected === 'function'
			? Reflect.apply(expected, undefined, [actual])
			: Bun.deepEquals(actual, expected, true);
}

/** A failed payload match means something different from nothing recorded: show what was. */
function recorded(what: string, payloads: readonly unknown[]): string {
	const shown = payloads
		.slice(0, 5)
		.map((payload) => Bun.inspect(payload, { depth: 4 }).slice(0, 300));

	const more =
		payloads.length > shown.length ? `\n...and ${payloads.length - shown.length} more` : '';

	return `${what} ${payloads.length} time(s), but no payload matched. Recorded:\n${shown.join('\n')}${more}`;
}

export function fakeMail() {
	const recorder = createMailRecorder();

	const count = (matcher: (message: RecordedMail) => boolean) =>
		recorder.sent().filter(matcher).length;

	return {
		...recorder,
		assertSent(matcher: (message: RecordedMail) => boolean) {
			assert.ok(count(matcher), 'Expected a matching message.');
		},
		assertNotSent(matcher: (message: RecordedMail) => boolean) {
			assert.equal(count(matcher), 0, 'Expected no matching message.');
		},
		assertSentTimes(matcher: (message: RecordedMail) => boolean, times: number) {
			assert.equal(count(matcher), times, 'Unexpected number of matching messages.');
		},
		assertNothingSent() {
			assert.equal(recorder.sent().length, 0, 'Expected no messages.');
		},
	};
}

export function fakeQueue() {
	const calls: { job: object; payload: unknown }[] = [];

	const driver: QueueDispatcher = {
		async dispatch(job, payload) {
			// The same check and frozen copy every queue producer applies.
			calls.push({ job, payload: snapshotQueuePayload(payload) });
		},
	};

	const label = (job: JobClass) => job.name || 'anonymous';

	const ofClass = (job: JobClass) => calls.filter((call) => call.job instanceof job);

	const pushed = (job: JobClass, payload?: Expected) =>
		ofClass(job).filter((call) => matches(call.payload, payload)).length;

	return {
		driver,
		assertPushed(job: JobClass, payload?: Expected) {
			if (pushed(job, payload)) {
				return;
			}

			const others = ofClass(job).map((call) => call.payload);

			assert.fail(
				others.length
					? recorded(`Job "${label(job)}" was pushed`, others)
					: `Expected job "${label(job)}" to be pushed.`,
			);
		},
		assertNotPushed(job: JobClass, payload?: Expected) {
			assert.equal(pushed(job, payload), 0, `Expected job "${label(job)}" not to be pushed.`);
		},
		assertPushedTimes(job: JobClass, times: number) {
			assert.equal(pushed(job), times, `Unexpected number of "${label(job)}" pushes.`);
		},
		assertNothingPushed() {
			assert.equal(calls.length, 0, 'Expected no jobs to be pushed.');
		},
	};
}

export function fakeEvents() {
	const calls: { event: string; payload: unknown }[] = [];

	const driver: EventDispatcher = {
		async dispatch(event, payload, signal) {
			signal?.throwIfAborted();
			calls.push({ event, payload: structuredClone(payload) });
		},
	};

	const named = (name: string) => calls.filter((call) => call.event === name);

	const dispatched = (name: string, payload?: Expected) =>
		named(name).filter((call) => matches(call.payload, payload)).length;

	return {
		driver,
		assertDispatched(name: string, payload?: Expected) {
			if (dispatched(name, payload)) {
				return;
			}

			const others = named(name).map((call) => call.payload);

			assert.fail(
				others.length
					? recorded(`Event "${name}" was dispatched`, others)
					: `Expected event "${name}".`,
			);
		},
		assertNotDispatched(name: string, payload?: Expected) {
			assert.equal(dispatched(name, payload), 0, `Expected no event "${name}".`);
		},
		assertDispatchedTimes(name: string, times: number) {
			assert.equal(dispatched(name), times, `Unexpected number of "${name}" dispatches.`);
		},
		assertNothingDispatched() {
			assert.equal(calls.length, 0, 'Expected no events.');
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
		assertMissing(key: string) {
			assert.ok(!files.has(key), `Unexpected storage key "${key}".`);
		},
		assertNothingStored() {
			assert.equal(files.size, 0, 'Expected no stored files.');
		},
	};
}
