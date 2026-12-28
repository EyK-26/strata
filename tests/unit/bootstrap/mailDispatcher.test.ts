import { expect, test } from 'bun:test';

import { deliverAccountMail } from '#bootstrap/auth/accountDelivery';
import {
	ACCOUNT_MAIL_MAX_IN_FLIGHT,
	accountMailMaxPending,
	createAccountMailDispatcher,
} from '#bootstrap/auth/mailDispatcher';
import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '#core/database/bindings';
import { runWithLogger } from '#core/logging/logger';
import { createApplication } from '#core/runtime/application';

import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

test('password reset delivery logs only safe codes and remains neutral if logging fails', async () => {
	const message = { to: 'private@example.test', subject: 'Reset', body: 'private signed link' };

	const sent: unknown[] = [];

	const deliver = (send: (mail: unknown) => Promise<void>) =>
		deliverAccountMail({ send }, message, 'Password reset');

	expect(
		await deliver(async (mail) => {
			sent.push(mail);
		}),
	).toBe(true);
	expect(sent).toEqual([message]);

	const logs: unknown[] = [];

	const failure = Object.assign(new Error(message.body), {
		code: 'SMTP_CONNECTION_FAILED',
		cause: { code: message.to },
	});

	const delivered = await runWithLogger(
		{
			info() {},
			debug() {},
			warn() {},
			error(...args) {
				logs.push(args);
				throw new Error('Logger unavailable');
			},
		},
		() =>
			deliver(async () => {
				throw failure;
			}),
	);

	expect(delivered).toBe(false);
	expect(logs).toEqual([
		['Password reset mail delivery failed', { codes: ['SMTP_CONNECTION_FAILED'] }],
	]);
});

test('password reset work is bounded and application shutdown drains accepted tasks', async () => {
	const application = createApplication({
		providers: [],
		services: createDatabaseBindings({
			main: UNOPENED_POSTGRES,
		}),
	});

	await application.start();
	const invoke = createPersistenceInvocation(application);

	const logs: unknown[] = [];

	const dispatch = createAccountMailDispatcher(
		invoke,
		{
			error(...args) {
				logs.push(args);
				throw new Error('Logger unavailable');
			},
			warn(...args) {
				logs.push(args);
				throw new Error('Logger unavailable');
			},
		},
		{ maxPending: 32 },
	);

	const release = Promise.withResolvers<void>();

	const placesTaken = Promise.withResolvers<void>();

	let entered = 0;

	let finished = 0;

	const work = async () => {
		if (++entered === ACCOUNT_MAIL_MAX_IN_FLIGHT) {
			placesTaken.resolve();
		}

		await release.promise;
		finished++;

		if (finished === 1) {
			throw new Error('private account details');
		}
	};

	try {
		for (let index = 0; index < 33; index++) {
			dispatch(1, work);
		}

		expect(entered).toBe(0);
		expect(dispatch.snapshot()).toEqual({
			pending: 32,
			maxPending: 32,
			dropped: 1,
		});
		expect(logs).toEqual([
			[
				'Account mail dispatcher full; mail dropped',
				{ maxPending: 32, strata_account_mail_dropped_total: 1 },
			],
		]);
		await placesTaken.promise;

		let stopped = false;

		const stopping = application.stop().then((result) => {
			stopped = true;

			return result;
		});

		// Let shutdown run every step it can before the gated work is released.
		for (let turn = 0; turn < 1000; turn++) {
			await Promise.resolve();
		}

		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(stopped).toBe(false);
		expect(finished).toBe(0);
		let settled = false;

		const settling = dispatch.settled().then(() => {
			settled = true;
		});

		await Promise.resolve();
		expect(settled).toBe(false);
		release.resolve();
		await settling;
		expect(finished).toBe(32);
		await stopping;
		await application.completion;
		expect(entered).toBe(32);
		expect(finished).toBe(32);
		expect(dispatch.snapshot()).toEqual({
			pending: 0,
			maxPending: 32,
			dropped: 1,
		});
		// No production flag was given, so the message stays out of the log.
		expect(logs.slice(1)).toEqual([
			['Account mail work unavailable', { codes: [], error: 'Error' }],
		]);

		const refused = Promise.withResolvers<void>();

		dispatch(1, async () => {
			throw new Error('Cannot start work after shutdown.');
		});
		await Promise.resolve().then(() => refused.resolve());
		await refused.promise;
		expect(logs).toHaveLength(3);
	} finally {
		release.resolve();
		await application.stop();
	}
});

test('a failed reset logs why outside production, and only its kind in production', async () => {
	for (const [production, logged] of [
		[false, { codes: [], error: 'TypeError', message: 'No host serves the workspace.' }],
		[true, { codes: [], error: 'TypeError' }],
	] as const) {
		const report = Promise.withResolvers<unknown>();

		const dispatch = createAccountMailDispatcher(
			async () => {
				throw new TypeError('No host serves the workspace.');
			},
			{ error: (_message, context) => report.resolve(context), warn() {} },
			{ production },
		);

		dispatch(1, async () => {});
		expect(await report.promise).toEqual(logged);
	}
});

test('account mail work runs as a draining system command for its workspace', async () => {
	const calls: unknown[] = [];

	const done = Promise.withResolvers<void>();

	const dispatch = createAccountMailDispatcher(
		async (envelope, work, options) => {
			calls.push([envelope, options]);
			const result = await work({} as never);

			done.resolve();

			return result;
		},
		{ error() {}, warn() {} },
	);

	dispatch(7, async () => {});
	await done.promise;
	// Without drainOnStop, application shutdown would cancel the accepted reset's database work.
	expect(calls).toEqual([
		[
			{
				kind: 'command',
				workspace: { id: 7 },
				actor: { kind: 'system', policy: 'auth.account-mail' },
			},
			{ drainOnStop: true },
		],
	]);
});

test("account-specific reset work never starts in the caller's microtask continuation", async () => {
	const application = createApplication({
		providers: [],
		services: createDatabaseBindings({
			main: UNOPENED_POSTGRES,
		}),
	});

	await application.start();

	try {
		const dispatch = createAccountMailDispatcher(createPersistenceInvocation(application), {
			error() {},
			warn() {},
		});

		const entered = Promise.withResolvers<void>();

		let started = false;

		dispatch(1, async () => {
			started = true;
			entered.resolve();
		});

		// The handler finishes its neutral response in microtasks; the reset waits for the event loop.
		for (let turn = 0; turn < 1000; turn++) {
			await Promise.resolve();
		}

		expect(started).toBe(false);
		await entered.promise;
		expect(started).toBe(true);
	} finally {
		await application.stop();
	}
});

test('the bound is configurable, and drops are counted with a rate-limited warning', async () => {
	const warnings: unknown[] = [];

	let now = 0;

	const release = Promise.withResolvers<void>();

	const dispatch = createAccountMailDispatcher(
		async (_envelope, work) => await work({} as never),
		{
			error() {
				throw new Error('No accepted reset fails here.');
			},
			warn: (...args) => warnings.push(args),
		},
		{ maxPending: 2, now: () => now },
	);

	const gated = async () => {
		await release.promise;
	};

	dispatch(1, gated);
	dispatch(1, gated);
	expect(dispatch.snapshot()).toEqual({
		pending: 2,
		maxPending: 2,
		dropped: 0,
	});

	for (const at of [0, 1, 29_999, 30_000, 30_001, 60_000]) {
		now = at;
		dispatch(1, async () => {
			throw new Error('A dropped reset never runs.');
		});
	}

	expect(dispatch.snapshot()).toEqual({
		pending: 2,
		maxPending: 2,
		dropped: 6,
	});
	// One warning per 30 seconds, carrying the running total and no account data.
	expect(warnings).toEqual([
		[
			'Account mail dispatcher full; mail dropped',
			{ maxPending: 2, strata_account_mail_dropped_total: 1 },
		],
		[
			'Account mail dispatcher full; mail dropped',
			{ maxPending: 2, strata_account_mail_dropped_total: 4 },
		],
		[
			'Account mail dispatcher full; mail dropped',
			{ maxPending: 2, strata_account_mail_dropped_total: 6 },
		],
	]);

	const { routes: metrics } = createMetricsRoutes({
		authorization: { production: false },
		accountMail: dispatch,
	});

	const body = await (await metrics['/metrics'](new Request('http://localhost/metrics'))).text();

	expect(body).toContain('# TYPE strata_account_mail_dropped_total counter');
	expect(body).toContain('strata_account_mail_dropped_total 6\n');
	expect(body).toContain('strata_account_mail_pending 2\n');
	expect(body).toContain('strata_account_mail_max_pending 2\n');
	release.resolve();

	for (const maxPending of [0, -1, 1.5, Number.NaN]) {
		expect(() =>
			createAccountMailDispatcher(
				async () => undefined as never,
				{ error() {}, warn() {} },
				{
					maxPending,
				},
			),
		).toThrow('Account mail maxPending must be a positive integer.');
	}

	const { routes: failing } = createMetricsRoutes({
		authorization: { production: false },
		accountMail: {
			snapshot() {
				throw new Error('private');
			},
		},
	});

	expect(
		await (await failing['/metrics'](new Request('http://localhost/metrics'))).text(),
	).toContain('strata_account_mail_collector_success 0');
});

test('account mail goes out a few at a time, in order of arrival, and all of it is waited for', async () => {
	const failures: unknown[] = [];

	const dispatch = createAccountMailDispatcher(async (_envelope, work) => await work({} as never), {
		error: (...args) => failures.push(args),
		warn() {},
	});

	const total = ACCOUNT_MAIL_MAX_IN_FLIGHT * 3;

	const gates = Array.from({ length: total }, () => Promise.withResolvers<void>());

	const started: number[] = [];

	let starts = Promise.withResolvers<void>();

	// Resets and written messages share the places, whether they succeed or not.
	gates.forEach(({ promise }, index) => {
		const work = async () => {
			started.push(index);
			starts.resolve();
			await promise;
		};

		if (index % 2) {
			dispatch.send(work);
		} else {
			dispatch(1, work);
		}
	});
	expect(dispatch.snapshot().pending).toBe(total);
	let settled = false;

	const settling = dispatch.settled().then(() => {
		settled = true;
	});

	const order = gates.map((_gate, index) => index);

	// A timer of zero after theirs: every place is taken by then.
	await Bun.sleep(1);
	expect(started).toEqual(order.slice(0, ACCOUNT_MAIL_MAX_IN_FLIGHT));

	for (const [index, gate] of gates.entries()) {
		starts = Promise.withResolvers<void>();

		if (index === 1) {
			gate.reject(new Error('The mail server refused it.'));
		} else {
			gate.resolve();
		}

		const next = ACCOUNT_MAIL_MAX_IN_FLIGHT + index + 1;

		if (next <= total) {
			// Each mail that ends lets exactly one more start.
			await starts.promise;
			expect(started).toEqual(order.slice(0, next));
			expect(settled).toBe(false);
		}
	}

	await settling;
	expect(started).toEqual(order);
	expect(dispatch.snapshot()).toEqual({ pending: 0, maxPending: 256, dropped: 0 });
	expect(failures).toEqual([['Account mail work unavailable', { codes: [], error: 'Error' }]]);

	// The places are free again.
	const later = Promise.withResolvers<void>();

	dispatch.send(async () => later.resolve());
	await later.promise;
});

test('ACCOUNT_MAIL_MAX_PENDING defaults to 256 and accepts 1 to 1024', () => {
	expect(accountMailMaxPending({})).toBe(256);
	expect(accountMailMaxPending({ ACCOUNT_MAIL_MAX_PENDING: '1' })).toBe(1);
	expect(accountMailMaxPending({ ACCOUNT_MAIL_MAX_PENDING: '1024' })).toBe(1024);
	for (const value of ['0', '1025', '-1', '12O', '1.5']) {
		expect(() => accountMailMaxPending({ ACCOUNT_MAIL_MAX_PENDING: value }), value).toThrow(
			'ACCOUNT_MAIL_MAX_PENDING',
		);
	}
});
