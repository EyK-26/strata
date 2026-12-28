/** What a boot is given, and what it returns in each mode. */

import type { Server } from 'bun';

import type { AuditExporter } from '#core/audit/exportAuditLogs';
import type { Application, ProviderDefinition } from '#core/contracts/application';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import type { ServiceDeclaration } from '#core/contracts/services';
import type { DatabaseDefinition } from '#core/database/bindings';
import type { OutboxWorkerTransport, SqlOutbox } from '#core/events/outbox/index';
import type { MailDriver } from '#core/mail/mailer';
import type { Notification } from '#core/notifications/notification';
import type { Notifiable } from '#core/notifications/types';
import type { QueueCapabilities, QueueDispatcher } from '#core/queue/index';
import type { JobRegistry } from '#core/queue/jobRegistry';
import type { QueueWorkerTransport } from '#core/queue/queueWorkerTransport';
import type { Storage } from '#core/storage/storage';

import type { CommandScope } from '../commandScope';
import type { AppRouteMap, ModuleServices, SeedContext } from '../contracts';
import type { PrunedRows, TableRights } from '../retention';
import type { UrlFor } from '../router/types';
import type { ApplicationSchedule, OwnedScheduledRuns } from '../schedule';
import type { TestTools } from '../testing/tools';

import type { ApplicationConfig } from './config';
import type { InitializedAppContext } from './context';

export interface BootstrapOptions {
	/** Enable test tools, and replace drivers, in an explicitly selected test database. */
	testing?: {
		readonly mail?: MailDriver;
		/** Told each notification after it was delivered. */
		readonly notified?: (recipient: Notifiable, notification: Notification) => void;
		/** Receives the log instead of the process streams. */
		readonly log?: import('#core/logging/logger').LogSink;
		readonly storage?: Storage;
		/** Replace a registered service by its token. */
		readonly services?: readonly ServiceDeclaration[];
	};
	/** Complete environment input for this boot. Defaults to process.env. */
	environment?: Readonly<Record<string, string | undefined>>;
	/** Schema changes are explicit in every environment. Defaults to false. */
	migrate?: boolean;
	transports?: readonly import('#core/contracts/application').TransportDefinition[];
	providers?: readonly ProviderDefinition[];
	services?: readonly ServiceDeclaration[];
	persistence?: Pick<import('#core/database/bindings').DatabaseDefinition, 'modelEffects'>;
	/** Which transports the boot starts and which fields it returns; defaults to command. */
	mode?: BootMode;
	server?: {
		port?: number;
		hostname?: string;
		deadlineMs?: number | false;
		idleGraceMs?: number | false;
	};
	onConstructed?: (application: Application) => undefined;
}

export type BootMode = 'http' | 'command' | 'worker' | 'outbox-worker';

/** What every boot returns, whatever its mode. */
export interface BootstrappedAppFields {
	application: Application;
	/** Present only when this boot explicitly enables testing on an isolated test database. */
	readonly testTools?: TestTools;
	auditExport: AuditExporter;
	invoke: PersistenceInvocation;
	readonly outbox: Readonly<Pick<SqlOutbox, 'publish'>>;
	context: InitializedAppContext;
	routes: AppRouteMap;
	/** The URL of a named route, for jobs, listeners, commands and mail. */
	readonly url: UrlFor;
	config: ApplicationConfig;
	queue: QueueDispatcher;
	/**
	 * What the configured queue can do; an absent capability is `undefined`. `driver` is
	 * QUEUE_DRIVER and `dispatcher` is `queue`. `failedJobs` replays recorded failures through
	 * `queue`: a replacement bound to QUEUE_TOKEN has it only if it also binds
	 * CORE_FAILED_JOB_REPLAYER_TOKEN.
	 */
	readonly queueCapabilities: QueueCapabilities;
	queueServices: import('#core/queue/queueServices').QueueServices;
	registry: JobRegistry;
}

/** The fields only one mode carries; on every other mode they are absent. */
type ModeOnlyField = 'server' | 'worker' | 'outboxWorker' | 'outboxOperations' | 'operations';

type AbsentExcept<K extends ModeOnlyField> = {
	readonly [P in Exclude<ModeOnlyField, K>]?: undefined;
};

/** `mode: 'http'`: the server is listening once the boot resolves. */
export interface HttpBootstrappedApp extends BootstrappedAppFields, AbsentExcept<'server'> {
	readonly mode: 'http';
	readonly server: Server<unknown>;
}

/** `mode: 'command'`, the default: operator surfaces, and no transport of its own. */
export interface CommandBootstrappedApp
	extends BootstrappedAppFields, AbsentExcept<'outboxOperations' | 'operations'> {
	readonly mode: 'command';
	/** The settings and packages a selected capability lacks: an HTTP boot would refuse with this message. */
	readonly unmetCapabilities: string | undefined;
	/** Every registered model: the application's and its modules'. */
	readonly models: NonNullable<DatabaseDefinition['models']>;
	/** A schedule holding the framework's tasks, the modules' and those of src/schedule.ts. */
	schedule(): Promise<ApplicationSchedule>;
	/** The claims of `schedule:run`, on a connection of their own; the caller closes them. */
	openScheduledRuns(): OwnedScheduledRuns;
	/** `strata prune`: delete now what the schedule would, and count it by table. */
	prune(): Promise<readonly PrunedRows[]>;
	/** The table rights the schedule, events and pruning need of the login they run on. */
	maintenanceRights(): readonly TableRights[];
	/** What commands and schedules are given. */
	readonly services: ModuleServices;
	/** Run a development seed in one transaction; with workspaces, in the given one. */
	seed(
		run: (context: SeedContext) => unknown,
		options?: { readonly workspaceId?: number },
	): Promise<void>;
	/** The database access a command or the tinker prompt is given. */
	readonly commandScope: CommandScope;
	/** What failed or waits in the outbox, and what an operator does about it. */
	readonly outboxOperations: OutboxCommandOperations;
	/** The separately validated operations authority; an application with workspaces has one. */
	readonly operations?: PersistenceInvocation;
}

/** `mode: 'worker'` (`queue:work`): the Redis worker transport is acquired, not yet polling. */
export interface WorkerBootstrappedApp extends BootstrappedAppFields, AbsentExcept<'worker'> {
	readonly mode: 'worker';
	readonly worker: QueueWorkerTransport;
}

/** `mode: 'outbox-worker'` (`outbox:work`): the outbox transport is acquired, not yet polling. */
export interface OutboxWorkerBootstrappedApp
	extends BootstrappedAppFields, AbsentExcept<'outboxWorker'> {
	readonly mode: 'outbox-worker';
	readonly outboxWorker: OutboxWorkerTransport;
}

/** A booted application; narrow it by `mode` to reach that mode's own fields. */
export type BootstrappedApp =
	| HttpBootstrappedApp
	| CommandBootstrappedApp
	| WorkerBootstrappedApp
	| OutboxWorkerBootstrappedApp;

/** Boot options that select `mode`. */
export type BootOptionsFor<M extends BootMode> = BootstrapOptions & { readonly mode: M };

/** The result of a boot in `mode`; a union when the mode is known only as a union. */
export type BootstrappedAppFor<M extends BootMode> = Extract<BootstrappedApp, { readonly mode: M }>;

export type OutboxCommandOperations = Readonly<
	Pick<SqlOutbox, 'getDelivery' | 'listFailed' | 'listUnregistered' | 'retry' | 'forget'>
>;
