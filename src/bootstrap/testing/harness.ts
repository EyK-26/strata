/**
 * `useApplication()`: the application of a test file, booted over a copy of the test database
 * and reset before every test.
 */

import assert from 'node:assert/strict';

import type { TransactionSession } from '#core/database/session';
import { StorageManager } from '#core/storage/storage';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import type { ActingAsOptions, RunOptions, TestUser, TestUserOptions } from './accounts';
import { bunTest } from './bunTest';
import { createClient, type TestCalls } from './client';
import { runTestSchedule } from './schedule';
import { applicationForFile, leaveApplication } from './sharing';
import type { Started, UseApplicationOptions } from './start';

const { afterAll, beforeAll, beforeEach, onTestFinished, setSystemTime } = bunTest;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Where = Readonly<Record<string, unknown>>;

/** What a clause of an assertion compares a column with; `undefined` would be compared to nothing. */
function compared([name, value]: readonly [string, unknown]): void {
	if (value === undefined) {
		throw new TypeError(
			`Column "${name}" is undefined in the assertion: pass its value, or null for IS NULL.`,
		);
	}
}

/** Starts with the table or the column PostgreSQL did not find. */
function unknownName(error: unknown, table: string): unknown {
	for (let cause = error; cause; cause = Reflect.get(Object(cause), 'cause')) {
		const state = Reflect.get(Object(cause), 'errno');

		if (state === '42P01') {
			return new Error(`Table "${table}" does not exist.`, { cause: error });
		}

		if (state === '42703') {
			const message = String(Reflect.get(Object(cause), 'message')).replace(/^column/, 'Column');

			return new Error(
				`${message.replace(/ of relation .*| does not exist.*/, '')} does not exist in table "${table}".`,
				{
					cause: error,
				},
			);
		}
	}

	return error;
}

function column(name: string): string {
	if (!IDENTIFIER.test(name)) {
		throw new TypeError(`"${name}" is not a table or column name.`);
	}

	return `"${name}"`;
}

let inUse = false;

/**
 * The application of this test file. Call it once, at the top of the file: it boots before the
 * first test and stops after the last, or stays for the next file with `shareApplication()`.
 */
export function useApplication(options: UseApplicationOptions = {}) {
	let started: Started | undefined;

	const state = (): Started => {
		assert(started, 'The application is available inside tests and their hooks.');

		return started;
	};

	/** Whether a test is running, and whether one has run: data made before is reset away. */
	let testing = false;

	const inTest = (): Started => {
		assert(
			testing,
			'The database is reset before every test: create data in the test, in beforeEach or in afterEach, not in beforeAll.',
		);

		return state();
	};

	const guest = createClient(
		() => state().host,
		'guest',
		async () => undefined,
	);

	beforeAll(async () => {
		assert(!inUse, 'Call useApplication() once in a test file.');

		inUse = true;
		started = await applicationForFile(options);
	}, 120_000);

	/** After every afterEach, so that one of the file may still use the application. */
	const finished = () => {
		testing = false;
		started?.http.verify();
	};

	beforeEach(async () => {
		// Bun refuses this in a concurrent test, and the tests of a file share one database.
		onTestFinished(finished);
		testing = true;

		// A failed boot has already been reported; the tests that follow say why they cannot run.
		await state().reset();
		guest.reset();
	}, 30_000);

	afterAll(async () => {
		const running = started;

		started = undefined;
		inUse = false;
		setSystemTime();

		if (running) {
			await leaveApplication(running);
		}
	}, 60_000);

	async function rows(table: string, where: Where, run: RunOptions) {
		const entries = Object.entries(where);

		entries.forEach(compared);

		const conditions = entries.map(([name, value], index) =>
			value === null ? `${column(name)} IS NULL` : `${column(name)} = $${index + 1}`,
		);

		const query = async (db: TransactionSession) => {
			const [matching] = await db.execute<{ count: number | string }>({
				text: `SELECT count(*) AS count FROM ${column(table)}${
					conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''
				}`,
				params: entries.map(([, value]) => value).filter((value) => value !== null),
			});

			const sample = await db.execute({
				text: `SELECT * FROM ${column(table)} LIMIT 5`,
				params: [],
			});

			return { count: Number(matching?.count), sample };
		};

		try {
			return await state().accounts.run(query, run);
		} catch (error) {
			throw unknownName(error, table);
		}
	}

	const described = (table: string, where: Where, sample: readonly unknown[]) =>
		`"${table}" matching ${JSON.stringify(where)}; the table holds: ${sample.length ? sample.map((row) => JSON.stringify(row).slice(0, 300)).join(' ') : 'nothing'}`;

	const calls: TestCalls = guest.calls;

	/** A workspace's subdomain; workspace 1 is on the APP_URL host. */
	const workspaceHost = async (named: number | string | WorkspaceContext) => {
		const { accounts, host } = state();

		const workspace = typeof named === 'number' ? await accounts.findWorkspace(named) : named;

		const slug =
			typeof workspace === 'string' ? workspace : workspace.id === 1 ? undefined : workspace.slug;

		return slug === undefined ? undefined : `${slug}.${new URL(host.origin).host}`;
	};

	return Object.freeze({
		...calls,
		/** The settings the application booted with, for a second boot such as a worker. */
		get environment() {
			return state().environment;
		},
		/** The booted application. */
		get app() {
			return state().booted;
		},
		user: async (input?: TestUserOptions) => inTest().accounts.user(input),
		/** A client signed in as `user`, with a session cookie or an API token. */
		actingAs(user: Pick<TestUser, 'id' | 'workspaceId'>, acting: ActingAsOptions = {}): TestCalls {
			return createClient(
				() => state().host,
				`user ${user.id}`,
				() => state().accounts.credential(user, acting, state().host.origin),
				async () =>
					state().subdomains && user.workspaceId !== undefined
						? workspaceHost(user.workspaceId)
						: undefined,
			).calls;
		},
		/**
		 * A visitor who is not signed in, on the host of a workspace named by its slug or id.
		 * Needs `workspaces.subdomains`.
		 */
		visiting(workspace: number | string | WorkspaceContext): TestCalls {
			return createClient(
				() => state().host,
				'guest',
				async () => undefined,
				async () => {
					if (!state().subdomains) {
						throw new TypeError('app.visiting() needs workspaces.subdomains.');
					}

					return workspaceHost(workspace);
				},
			).calls;
		},
		workspace: async (slug?: string) => inTest().accounts.workspace(slug),
		run: async <T>(work: (db: TransactionSession) => T | Promise<T>, run?: RunOptions) =>
			inTest().accounts.run(work, run),
		async assertDatabaseHas(table: string, where: Where, run: RunOptions = {}) {
			const { count, sample } = await rows(table, where, run);

			if (!count) {
				throw new Error(`Expected a row in ${described(table, where, sample)}`);
			}
		},
		async assertDatabaseMissing(table: string, where: Where, run: RunOptions = {}) {
			const { count, sample } = await rows(table, where, run);

			if (count) {
				throw new Error(`Expected no row in ${described(table, where, sample)}`);
			}
		},
		async assertDatabaseCount(
			table: string,
			expected: number,
			where: Where = {},
			run: RunOptions = {},
		) {
			const { count, sample } = await rows(table, where, run);

			if (count !== expected) {
				throw new Error(
					`Expected ${expected} rows, not ${count}, in ${described(table, where, sample)}`,
				);
			}
		},
		get mail() {
			return state().mail.api;
		},
		get notifications() {
			return state().notifications.api;
		},
		get queue() {
			return state().queue.api;
		},
		get events() {
			return state().events.api;
		},
		get storage() {
			const { files } = state().storage;

			const has = (path: string, run: RunOptions) => {
				const manager = new StorageManager(state().storage.driver, {
					workspaceScoped: state().tools.operations !== undefined,
				});

				if (!state().tools.operations) {
					return manager.exists(path);
				}

				const workspace = run.workspace ?? 1;

				return Promise.resolve(
					runWithWorkspace(
						{ id: typeof workspace === 'object' ? workspace.id : workspace, slug: 'test' },
						() => manager.exists(path),
					),
				);
			};

			return {
				async assertExists(path: string, run: RunOptions = {}) {
					if (!(await has(path, run))) {
						throw new Error(
							`Expected the file "${path}"; stored: ${[...files.keys()].join(', ') || 'nothing'}.`,
						);
					}
				},
				async assertMissing(path: string, run: RunOptions = {}) {
					if (await has(path, run)) {
						throw new Error(`Expected no file "${path}".`);
					}
				},
				assertNothingStored() {
					if (files.size) {
						throw new Error(`Expected no files; stored: ${[...files.keys()].join(', ')}.`);
					}
				},
			};
		},
		/** Outbound requests: fake their answers; any other request fails the test. */
		get http() {
			return state().http.api;
		},
		outbox: Object.freeze({
			/** Process the deliveries that are due, with their listeners. */
			async drain({ maxDeliveries = 100 }: { maxDeliveries?: number } = {}) {
				let processed = 0;

				while (processed < maxDeliveries && (await state().tools.outbox.processNext({}))) {
					processed++;
				}

				return Object.freeze({ processed, reachedLimit: processed === maxDeliveries });
			},
		}),
		schedule: Object.freeze({
			/** Run the scheduled tasks that are due at `now`; returns how many ran. */
			async run(now: Date = new Date()) {
				const { schedule, tools } = state();

				return runTestSchedule(await schedule(), now, tools.operations ?? tools.invoke);
			},
		}),
		/** Set the application's clock; the database keeps its own. */
		travelTo: (date: Date) => void setSystemTime(date),
		travelBack: () => void setSystemTime(),
	});
}

export type TestHarness = ReturnType<typeof useApplication>;

export type { WorkspaceContext };
