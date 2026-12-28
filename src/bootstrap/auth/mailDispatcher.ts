import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import type { ExecutionPersistence, PersistenceInvocation } from '#core/contracts/persistence';
import type { TransactionSession } from '#core/database/session';
import type { Logger } from '#core/logging/logger';
import { transportErrorCodes } from '#core/mail/mailer';

/** Takes the account mail that no request waits for. */
export interface AccountMailDispatcher {
	/** Looks an account up and writes to it, in an execution of its own after the response. */
	(workspaceId: number, work: (ports: ExecutionPersistence) => Promise<void>): void;
	/** Sends a mail that is written already. It starts no execution, which a stop would refuse. */
	send(work: () => Promise<unknown>): void;
}

/** Account work that must run in a workspace after the request's transaction has ended. */
export type WorkspaceRunner = (
	workspaceId: number,
	work: (database: TransactionSession) => Promise<void>,
) => Promise<void>;

export function createWorkspaceRunner(invoke: PersistenceInvocation): WorkspaceRunner {
	return (workspaceId, work) =>
		invoke(
			{
				kind: 'command',
				workspace: { id: workspaceId },
				actor: { kind: 'system', policy: 'auth.invitation-mail' },
			},
			(ports) => ports.policy.run(ports.database, { kind: 'workspace', workspaceId }, work),
		);
}

/** Process-local account mail observations for the metrics endpoint. */
export interface AccountMailDispatchSnapshot {
	/** Account mails waiting or being sent, and how many of them the process holds. */
	readonly pending: number;
	readonly maxPending: number;
	/** Account mails refused because the process held that many. */
	readonly dropped: number;
}

export type ObservedAccountMailDispatcher = AccountMailDispatcher & {
	snapshot(): AccountMailDispatchSnapshot;
	/** Resolves once the mail accepted so far is over: a stop waits for it, and so do tests. */
	settled(): Promise<void>;
};

const DEFAULT_MAX_PENDING = 256;

/** The typed account mail variables the framework reads, with their defaults. */
export const accountMailEnvSchema = defineEnvSchema({
	ACCOUNT_MAIL_MAX_PENDING: {
		integer: true,
		minimum: 1,
		maximum: 1024,
		default: String(DEFAULT_MAX_PENDING),
	},
});

/** Account mails one process holds, waiting or being sent, before it drops new ones. */
export function accountMailMaxPending(env: Readonly<Record<string, string | undefined>>): number {
	return resolveEnv(accountMailEnvSchema, env).ACCOUNT_MAIL_MAX_PENDING;
}

/** Each mail opens a connection of its own, and a mail server refuses too many at once. */
export const ACCOUNT_MAIL_MAX_IN_FLIGHT = 8;

const DROP_WARNING_INTERVAL_MS = 30_000;

/** Account mail is sent after the HTTP response, a few at a time, and may outlive the client. */
export function createAccountMailDispatcher(
	invoke: PersistenceInvocation,
	logger: Pick<Logger, 'error' | 'warn'>,
	options: {
		readonly maxPending?: number;
		readonly now?: () => number;
		/** `false` logs a failure's message as well as its name. */
		readonly production?: boolean;
	} = {},
): ObservedAccountMailDispatcher {
	const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;

	const now = options.now ?? (() => performance.now());

	if (!Number.isSafeInteger(maxPending) || maxPending < 1) {
		throw new TypeError('Account mail maxPending must be a positive integer.');
	}

	const pending = new Set<Promise<void>>();

	const waiting: (() => void)[] = [];

	let inFlight = 0;

	let dropped = 0;

	let warnedAt: number | undefined;

	const report = (error: unknown) => {
		try {
			const failure = error instanceof Error ? error : undefined;

			logger.error('Account mail work unavailable', {
				codes: transportErrorCodes(error),
				error: failure?.name ?? typeof error,
				...(options.production === false ? { message: failure?.message } : {}),
			});
		} catch {
			// A logging failure cannot alter the accepted response.
		}
	};

	// A full process drops the mail; the client still gets the neutral response.
	const drop = () => {
		dropped = Math.min(Number.MAX_SAFE_INTEGER, dropped + 1);

		const at = now();

		if (warnedAt !== undefined && at - warnedAt < DROP_WARNING_INTERVAL_MS) {
			return;
		}

		warnedAt = at;

		try {
			logger.warn('Account mail dispatcher full; mail dropped', {
				maxPending,
				strata_account_mail_dropped_total: dropped,
			});
		} catch {
			// A logging failure cannot alter the accepted response.
		}
	};

	/** Runs the work when one of the few places is free, in order of arrival. */
	const inTurn = async (work: () => Promise<unknown>) => {
		// Leave the request's microtask continuation first, so the neutral response is complete
		// before any account-specific work runs.
		await Bun.sleep(0);

		if (inFlight >= ACCOUNT_MAIL_MAX_IN_FLIGHT) {
			// Whoever ends hands its place over.
			await new Promise<void>((resolve) => waiting.push(resolve));
		} else {
			inFlight++;
		}

		try {
			await work();
		} finally {
			const next = waiting.shift();

			if (next) {
				next();
			} else {
				inFlight--;
			}
		}
	};

	const accept = (run: () => Promise<void>) => {
		if (pending.size >= maxPending) {
			drop();

			return;
		}

		const settle = async () => {
			try {
				await run();
			} catch (error) {
				report(error);
			}
		};

		const running: Promise<void> = settle().finally(() => pending.delete(running));

		pending.add(running);
	};

	const dispatch = (workspaceId: number, work: (ports: ExecutionPersistence) => Promise<void>) =>
		accept(() =>
			invoke(
				{
					kind: 'command',
					workspace: { id: workspaceId },
					actor: { kind: 'system', policy: 'auth.account-mail' },
				},
				(ports) => inTurn(() => work(ports)),
				// Shutdown waits for accepted mail, which keeps its database access meanwhile.
				{ drainOnStop: true },
			),
		);

	return Object.assign(dispatch, {
		send: (work: () => Promise<unknown>) => accept(() => inTurn(work)),
		snapshot: (): AccountMailDispatchSnapshot =>
			Object.freeze({ pending: pending.size, maxPending, dropped }),
		settled: async () => void (await Promise.all(pending)),
	});
}
