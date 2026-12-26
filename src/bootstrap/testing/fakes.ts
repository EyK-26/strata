/**
 * What the application under test sends out: mail, jobs, events, files and outbound requests.
 * Each records what happened and is emptied between tests.
 */
import assert from 'node:assert/strict';

import { EventBus } from '#core/events/index';
import type { MailDriver, MailMessage } from '#core/mail/mailer';
import type { Notification } from '#core/notifications/notification';
import type { Notifiable } from '#core/notifications/types';
import { type QueueDispatcher, snapshotQueuePayload } from '#core/queue/index';
import type { StorageDriver } from '#core/storage/storage';

export type RecordedMail = Readonly<Omit<MailMessage, 'signal'>>;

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
	const lines = payloads
		.slice(0, 5)
		.map((payload) => Bun.inspect(payload, { depth: 4 }).slice(0, 300));

	const more =
		payloads.length > lines.length ? `\n...and ${payloads.length - lines.length} more` : '';

	return `${what} ${payloads.length} time(s), but no payload matched. Recorded:\n${lines.join('\n')}${more}`;
}

export function mailFake() {
	const messages: RecordedMail[] = [];

	const driver: MailDriver = Object.freeze({
		async send({ signal, to, subject, body, html }: MailMessage) {
			signal?.throwIfAborted();
			messages.push(Object.freeze({ to, subject, body, ...(html === undefined ? {} : { html }) }));
		},
	});

	const count = (matcher: (message: RecordedMail) => boolean) => messages.filter(matcher).length;

	return {
		driver,
		clear: () => void messages.splice(0),
		api: Object.freeze({
			sent: (): readonly RecordedMail[] => Object.freeze([...messages]),
			assertSent(matcher: (message: RecordedMail) => boolean) {
				assert.ok(
					count(matcher),
					messages.length
						? recorded('Mail was sent', messages)
						: 'Expected a matching message; no mail was sent.',
				);
			},
			assertNotSent(matcher: (message: RecordedMail) => boolean) {
				assert.equal(count(matcher), 0, 'Expected no matching message.');
			},
			assertSentTimes(matcher: (message: RecordedMail) => boolean, times: number) {
				assert.equal(count(matcher), times, 'Unexpected number of matching messages.');
			},
			assertNothingSent() {
				assert.equal(messages.length, 0, recorded('Expected no mail; it was sent', messages));
			},
		}),
	};
}

export type RecordedNotification = Readonly<{
	recipient: Notifiable;
	notification: Notification;
}>;

/** Records what was sent; its channels deliver as usual, mail into the mail fake. */
export function notificationFake() {
	const sent: RecordedNotification[] = [];

	const count = (matcher: (entry: RecordedNotification) => boolean) => sent.filter(matcher).length;

	return {
		record: (recipient: Notifiable, notification: Notification) =>
			void sent.push(Object.freeze({ recipient, notification })),
		clear: () => void sent.splice(0),
		api: Object.freeze({
			sent: (): readonly RecordedNotification[] => Object.freeze([...sent]),
			assertSent(matcher: (entry: RecordedNotification) => boolean) {
				assert.ok(
					count(matcher),
					sent.length
						? recorded('A notification was sent', sent)
						: 'Expected a matching notification; none was sent.',
				);
			},
			assertNotSent(matcher: (entry: RecordedNotification) => boolean) {
				assert.equal(count(matcher), 0, 'Expected no matching notification.');
			},
			assertSentTimes(matcher: (entry: RecordedNotification) => boolean, times: number) {
				assert.equal(count(matcher), times, 'Unexpected number of matching notifications.');
			},
			assertNothingSent() {
				assert.equal(sent.length, 0, recorded('Expected no notification; some were sent', sent));
			},
		}),
	};
}

export function queueFake() {
	const calls: { job: object; payload: unknown }[] = [];

	let held = false;

	const label = (job: JobClass) => job.name || 'anonymous';

	const ofClass = (job: JobClass) => calls.filter((call) => call.job instanceof job);

	const pushed = (job: JobClass, payload?: Expected) =>
		ofClass(job).filter((call) => matches(call.payload, payload)).length;

	return {
		/** Record every job, and run it unless the queue is faked. */
		wrap(queue: QueueDispatcher): QueueDispatcher {
			return {
				async dispatch(job, payload, ...rest) {
					// The same check and frozen copy every queue producer applies.
					calls.push({ job, payload: snapshotQueuePayload(payload) });

					if (!held) {
						await queue.dispatch(job, payload, ...rest);
					}
				},
			};
		},
		clear() {
			calls.splice(0);
			held = false;
		},
		api: Object.freeze({
			/** For the rest of the test, record jobs without running them. */
			fake() {
				held = true;
			},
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
		}),
	};
}

export function eventFake() {
	const calls: { event: string; payload: unknown }[] = [];

	let held = false;

	/** The application's bus: its listeners run as usual, unless events are faked. */
	class RecordingEventBus extends EventBus {
		override async dispatch(event: string, payload: unknown, signal?: AbortSignal): Promise<void> {
			signal?.throwIfAborted();
			calls.push({ event, payload: structuredClone(payload) });

			if (!held) {
				await super.dispatch(event, payload, signal);
			}
		}
	}

	const named = (name: string) => calls.filter((call) => call.event === name);

	const dispatched = (name: string, payload?: Expected) =>
		named(name).filter((call) => matches(call.payload, payload)).length;

	return {
		bus: (): EventBus => new RecordingEventBus(),
		clear() {
			calls.splice(0);
			held = false;
		},
		api: Object.freeze({
			/** For the rest of the test, record events without running their listeners. */
			fake() {
				held = true;
			},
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
		}),
	};
}

export function storageFake() {
	const files = new Map<string, Uint8Array>();

	const bytes = async (value: string | Uint8Array | Blob | ReadableStream) =>
		new Uint8Array(await new Response(value).arrayBuffer());

	const driver: StorageDriver = {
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
			files.set(key, await bytes(value));

			return key;
		},
		async readStream(key, options) {
			options?.signal?.throwIfAborted();

			const file = files.get(key)?.slice();

			return file ? new Blob([file]).stream() : null;
		},
		async writeStream(key, value, options) {
			options?.signal?.throwIfAborted();
			files.set(key, await bytes(value));

			return key;
		},
	};

	return {
		driver,
		files,
		clear: () => files.clear(),
	};
}

/** A faked answer: JSON, a `Response`, or one computed from the request. */
export type FakeAnswer =
	| Response
	| { readonly status?: number; readonly json?: unknown; readonly body?: string }
	| ((request: Request) => Response | Promise<Response>);

export function httpFake() {
	const fakes: { url: string; answer: FakeAnswer }[] = [];

	const sent: Request[] = [];

	const stray: string[] = [];

	const real = globalThis.fetch;

	/** `*` at the end matches any rest of the URL. */
	const covers = (pattern: string, url: string) =>
		pattern.endsWith('*') ? url.startsWith(pattern.slice(0, -1)) : url === pattern;

	async function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const request =
			input instanceof Request ? new Request(input, init) : new Request(String(input), init);

		const { hostname } = new URL(request.url);

		const found = fakes.findLast(({ url }) => covers(url, request.url));

		// A server the test started itself.
		if (!found && ['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
			return real(input, init);
		}

		sent.push(request.clone());

		if (!found) {
			const line = `${request.method} ${request.url}`;

			stray.push(line);
			throw new Error(unfaked(line));
		}

		if (typeof found.answer === 'function') {
			return found.answer(request);
		}

		if (found.answer instanceof Response) {
			return found.answer.clone();
		}

		const { status = 200, json, body } = found.answer;

		return json === undefined
			? new Response(body ?? null, { status })
			: Response.json(json, { status });
	}

	const unfaked = (line: string) =>
		`Unexpected outbound request ${line}. Fake it: app.http.fake("${line.split(' ')[1]}", { status: 200, json: {} })`;

	const called = (url: string) => sent.filter((request) => covers(url, request.url)).length;

	return {
		/** Replaces the global `fetch`; the marker tells `safeFetch` not to resolve the host. */
		install() {
			globalThis.fetch = Object.assign(answer, {
				preconnect: real.preconnect,
				[Symbol.for('@getstrata/fakeFetch')]: true,
			});
		},
		restore() {
			globalThis.fetch = real;
		},
		/** Fails the test whose code swallowed an unfaked request. */
		verify() {
			const [first] = stray.splice(0);

			if (first) {
				throw new Error(unfaked(first));
			}
		},
		clear() {
			fakes.splice(0);
			sent.splice(0);
			stray.splice(0);
		},
		api: Object.freeze({
			fake(url: string, response: FakeAnswer) {
				fakes.push({ url: url.endsWith('*') ? url : new URL(url).href, answer: response });
			},
			sent: (): readonly Request[] => Object.freeze([...sent]),
			assertSent(url: string) {
				assert.ok(
					called(url),
					`Expected a request to ${url}. Sent: ${sent.map((request) => request.url).join(', ') || 'none'}.`,
				);
			},
			assertNothingSent() {
				assert.equal(sent.length, 0, `Expected no outbound requests; got ${sent[0]?.url}.`);
			},
		}),
	};
}
