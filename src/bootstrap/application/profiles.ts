import type { TransportDefinition } from '@getstrata/core/contracts/application';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import { createOutboxWorkerTransport, type SqlOutbox } from '@getstrata/core/events/outbox';
import type { LogWriter } from '@getstrata/core/logging/logger';
import { createQueueWorkerTransport } from '@getstrata/core/queue/queueWorkerTransport';
import type { Server } from 'bun';

import type {
	BootMode,
	CommandBootstrappedApp,
	HttpBootstrappedApp,
	OutboxWorkerBootstrappedApp,
	WorkerBootstrappedApp,
} from '../application';

/** What a mode adds to the result every boot shares. */
interface ModeFields {
	readonly http: Pick<HttpBootstrappedApp, 'mode' | 'server'>;
	readonly command: Pick<CommandBootstrappedApp, 'mode' | 'outboxOperations' | 'operations'>;
	readonly worker: Pick<WorkerBootstrappedApp, 'mode' | 'worker'>;
	readonly 'outbox-worker': Pick<OutboxWorkerBootstrappedApp, 'mode' | 'outboxWorker'>;
}

/** The parts of the boot a mode's transports are made from. */
interface BootModeParts {
	readonly logger: LogWriter;
	readonly http: { readonly transport: TransportDefinition; readonly server?: Server<unknown> };
	readonly outboxToken: ServiceToken<SqlOutbox>;
	readonly queueWorker: Omit<Parameters<typeof createQueueWorkerTransport>[0], 'redisUrl'>;
}

/** Read once the application is ready. */
interface StartedParts {
	readonly outbox: SqlOutbox;
	/** The separately validated operations authority; undefined without one. */
	readonly operations: PersistenceInvocation | undefined;
}

interface ModeAssembly<M extends BootMode> {
	/** The mode's own transports; they start after the caller's and stop before them. */
	readonly transports: readonly TransportDefinition[];
	fields(started: StartedParts): ModeFields[M];
}

interface BootProfile<M extends BootMode> {
	readonly mode: M;
	/** Command boots alone publish operator surfaces: outbox operations and the operations authority. */
	readonly operator: boolean;
	/** Refuses, before anything opens, an environment the mode cannot run with. */
	prepare(
		env: Readonly<Record<string, string | undefined>>,
	): (parts: BootModeParts) => ModeAssembly<M>;
}

const http: BootProfile<'http'> = {
	mode: 'http',
	operator: false,
	prepare: () => (parts) => ({
		transports: [parts.http.transport],
		fields() {
			const server = parts.http.server;

			if (!server) {
				throw new Error('HTTP transport did not start.');
			}

			return { mode: 'http', server };
		},
	}),
};

const command: BootProfile<'command'> = {
	mode: 'command',
	operator: true,
	prepare: () => () => ({
		transports: [],
		fields: ({ outbox, operations }) => ({
			mode: 'command',
			outboxOperations: Object.freeze({
				getDelivery: outbox.getDelivery.bind(outbox),
				listFailed: outbox.listFailed.bind(outbox),
				replay: outbox.replay.bind(outbox),
				pruneCompleted: outbox.pruneCompleted.bind(outbox),
			}),
			...(operations ? { operations } : {}),
		}),
	}),
};

const worker: BootProfile<'worker'> = {
	mode: 'worker',
	operator: false,
	prepare(env) {
		const redisUrl = env.REDIS_URL;

		if (!redisUrl) {
			throw new Error('queue:work requires REDIS_URL.');
		}

		return (parts) => {
			const transport = createQueueWorkerTransport({ ...parts.queueWorker, redisUrl });

			return {
				transports: [transport.transport],
				fields: () => ({ mode: 'worker', worker: transport }),
			};
		};
	},
};

const outboxWorker: BootProfile<'outbox-worker'> = {
	mode: 'outbox-worker',
	operator: false,
	prepare: () => (parts) => {
		const transport = createOutboxWorkerTransport(parts.outboxToken, { logger: parts.logger });

		return {
			transports: [transport.transport],
			fields: () => ({ mode: 'outbox-worker', outboxWorker: transport }),
		};
	},
};

/** One profile per boot mode: its environment check, transports and result fields. */
const BOOT_PROFILES: { readonly [M in BootMode]: BootProfile<M> } = Object.freeze({
	http,
	command,
	worker,
	'outbox-worker': outboxWorker,
});

/** The profile of `mode`; an unknown mode fails before the boot opens anything. */
function bootProfile(mode: BootMode): (typeof BOOT_PROFILES)[BootMode] {
	if (!Object.hasOwn(BOOT_PROFILES, mode)) {
		throw new TypeError('Boot mode must be one of http, command, worker, outbox-worker.');
	}

	return BOOT_PROFILES[mode];
}

export type { BootModeParts, BootProfile, ModeAssembly, ModeFields, StartedParts };
export { BOOT_PROFILES, bootProfile };
