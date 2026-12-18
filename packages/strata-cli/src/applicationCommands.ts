import { pathToFileURL } from 'node:url';

import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';

import type { OutboxCommandApplication } from './outboxFailed';
import type { OutboxWorkerApplication } from './outboxWorker';
import type { QueueCommandApplication } from './queueFailed';

/** What a command boot gives the failed-job, outbox, OpenAPI and schedule commands. */
interface CommandApp extends QueueCommandApplication, OutboxCommandApplication {
	readonly routes: AppRouteDeclarations;
	readonly context: { dispose(): Promise<void> };
}

/** The application's `bootstrapApp`/`createApp`: each mode returns the fields it requires. */
interface AppFactory {
	(options: { migrate: false; mode: 'command' }): Promise<CommandApp>;
	(options: { migrate: false; mode: 'worker' }): Promise<QueueCommandApplication>;
	(options: { migrate: false; mode: 'outbox-worker' }): Promise<OutboxWorkerApplication>;
}

import { createScheduleRunOptions } from '@getstrata/bootstrap/schedule';
import {
	resolveShutdownTimeoutMs,
	resolveSupervisorPid,
} from '@getstrata/core/lifecycle/gracefulShutdown';

import { applicationHandlers } from './commandDefinitions';
import {
	createOpenApiCheckCommand,
	createOpenApiGenerateCommand,
	createOpenApiValidateCommand,
} from './openapi';
import { createOutboxFailedCommands } from './outboxFailed';
import { runOutboxWorkerCommand } from './outboxWorker';
import { createQueueFailedCommands } from './queueFailed';
import { createQueueQuarantineCommands, environmentQuarantineOpener } from './queueQuarantine';
import { runQueueWorkerCommand } from './queueWorker';
import { createScheduleRunCommand } from './schedule';
import type { StrataAppConfig, StrataCommandLoader, StrataCommandMap } from './types';

/** The handlers of the commands that boot the application named by strata.config.ts. */
interface ApplicationRuntime {
	readonly queueWork: StrataCommandLoader;
	readonly outboxWork: StrataCommandLoader;
	readonly outboxFailed: StrataCommandLoader;
	readonly outboxReplay: StrataCommandLoader;
	readonly outboxPrune: StrataCommandLoader;
	readonly queueFailed: StrataCommandLoader;
	readonly queueRetry: StrataCommandLoader;
	readonly queueFlushFailed: StrataCommandLoader;
	readonly queueQuarantined: StrataCommandLoader;
	readonly queueForgetQuarantined: StrataCommandLoader;
	readonly queueFlushQuarantined: StrataCommandLoader;
	readonly queueRecoverQuarantined: StrataCommandLoader;
	readonly openapiGenerate: StrataCommandLoader;
	readonly openapiValidate: StrataCommandLoader;
	readonly openapiCheck: StrataCommandLoader;
	scheduleRun(schedulePath: string): StrataCommandLoader;
}

function applicationRuntime(applicationPath: string): ApplicationRuntime {
	const load = async () =>
		(await import(pathToFileURL(applicationPath).href)) as {
			bootstrapApp: AppFactory;
			createApp: AppFactory;
		};

	const boot = async () => (await load()).bootstrapApp({ migrate: false, mode: 'command' });

	const failed = createQueueFailedCommands(boot, environmentQuarantineOpener(process.env));

	const outboxFailed = createOutboxFailedCommands(boot);

	const quarantine = () => createQueueQuarantineCommands(process.env, boot);

	const openapi =
		(factory: typeof createOpenApiGenerateCommand): StrataCommandLoader =>
		async () =>
		async () => {
			let app: CommandApp | undefined;

			await factory(
				async () => {
					app = await (await load()).createApp({ migrate: false, mode: 'command' });

					return app;
				},
				async () => {
					await app?.context.dispose();
				},
			)();
		};

	return {
		queueWork: async () => () =>
			runQueueWorkerCommand({
				timeoutMs: resolveShutdownTimeoutMs(process.env),
				environment: Object.freeze({ ...process.env }),
				supervisorPid: resolveSupervisorPid(process.env, process.ppid),
				boot: async () => (await load()).bootstrapApp({ migrate: false, mode: 'worker' }),
			}),
		outboxWork: async () => () =>
			runOutboxWorkerCommand({
				timeoutMs: resolveShutdownTimeoutMs(process.env),
				supervisorPid: resolveSupervisorPid(process.env, process.ppid),
				boot: async () => (await load()).bootstrapApp({ migrate: false, mode: 'outbox-worker' }),
			}),
		outboxFailed: async () => outboxFailed.outboxFailedCommand,
		outboxReplay: async () => outboxFailed.outboxReplayCommand,
		outboxPrune: async () => outboxFailed.outboxPruneCommand,
		queueFailed: async () => failed.queueFailedCommand,
		queueRetry: async () => failed.queueRetryCommand,
		queueFlushFailed: async () => failed.queueFlushFailedCommand,
		queueQuarantined: async () => quarantine().queueQuarantinedCommand,
		queueForgetQuarantined: async () => quarantine().queueForgetQuarantinedCommand,
		queueFlushQuarantined: async () => quarantine().queueFlushQuarantinedCommand,
		queueRecoverQuarantined: async () => quarantine().queueRecoverQuarantinedCommand,
		openapiGenerate: openapi(createOpenApiGenerateCommand),
		openapiValidate: openapi(createOpenApiValidateCommand),
		openapiCheck: openapi(createOpenApiCheckCommand),
		scheduleRun: (schedulePath) => async () => async () => {
			const environment = Object.freeze({ ...process.env });

			let app: CommandApp | undefined;

			await createScheduleRunCommand(
				async () => {
					app = await boot();
					const { createSchedule } = await import(pathToFileURL(schedulePath).href);

					return createSchedule(app, environment);
				},
				async () => {
					await app?.context.dispose();
				},
				{
					scheduler: createScheduleRunOptions(environment),
					timeoutMs: resolveShutdownTimeoutMs(environment),
					ownerTimeoutMs: () => app?.config?.shutdownTimeoutMs,
					supervisorPid: resolveSupervisorPid(environment, process.ppid),
				},
			)();
		},
	};
}

/** The application commands strata.config.ts enables; none without an application entry. */
function applicationCommands(config: StrataAppConfig): StrataCommandMap {
	return config.application
		? applicationHandlers(config, applicationRuntime(config.application))
		: {};
}

export type { ApplicationRuntime };
export { applicationCommands };
