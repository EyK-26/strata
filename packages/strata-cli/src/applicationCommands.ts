import type { CommandBootstrappedApp } from '@getstrata/bootstrap/application';

import type { OutboxCommandApplication } from './outboxFailed';
import type { QueueCommandApplication } from './queueFailed';

/** What a command boot gives the failed-job, outbox and schedule commands. */
interface CommandApp extends QueueCommandApplication, OutboxCommandApplication {
	readonly schedule: CommandBootstrappedApp['schedule'];
	readonly context: { dispose(): Promise<void> };
}

import { createScheduleRunOptions } from '@getstrata/bootstrap/schedule';
import {
	resolveShutdownTimeoutMs,
	resolveSupervisorPid,
} from '@getstrata/core/lifecycle/gracefulShutdown';

import { applicationHandlers } from './commandDefinitions';
import { loadApplication } from './loadApplication';
import { createOpenApiCheckCommand, createOpenApiGenerateCommand } from './openapi';
import { createOutboxFailedCommands } from './outboxFailed';
import { runOutboxWorkerCommand } from './outboxWorker';
import { createQueueFailedCommands } from './queueFailed';
import { createQueueQuarantineCommands, environmentQuarantineOpener } from './queueQuarantine';
import { runQueueWorkerCommand } from './queueWorker';
import { createScheduleRunCommand } from './schedule';
import type { StrataAppConfig, StrataCommandLoader, StrataCommandMap } from './types';

/** The handlers of the commands that boot the application. */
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
	readonly openapiCheck: StrataCommandLoader;
	scheduleRun(listOnly?: boolean): StrataCommandLoader;
}

function applicationRuntime(application: StrataAppConfig): ApplicationRuntime {
	const load = () => loadApplication(application);

	const boot = async () => (await load()).boot({ mode: 'command' });

	const failed = createQueueFailedCommands(
		boot,
		environmentQuarantineOpener(process.env),
		process.env,
	);

	const outboxFailed = createOutboxFailedCommands(boot);

	const quarantine = () => createQueueQuarantineCommands(process.env, boot);

	const openapi =
		(factory: typeof createOpenApiGenerateCommand): StrataCommandLoader =>
		async () =>
		async (...args) => {
			const environment = Object.freeze({ ...process.env });

			await factory(
				async () => (await load()).inspectRoutes(environment),
				undefined,
				undefined,
				args.includes('--sdk'),
			)();
		};

	return {
		queueWork: async () => () =>
			runQueueWorkerCommand({
				timeoutMs: resolveShutdownTimeoutMs(process.env),
				environment: Object.freeze({ ...process.env }),
				supervisorPid: resolveSupervisorPid(process.env, process.ppid),
				boot: async () => (await load()).boot({ mode: 'worker' }),
			}),
		outboxWork: async () => () =>
			runOutboxWorkerCommand({
				timeoutMs: resolveShutdownTimeoutMs(process.env),
				supervisorPid: resolveSupervisorPid(process.env, process.ppid),
				boot: async () => (await load()).boot({ mode: 'outbox-worker' }),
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
		openapiCheck: openapi(createOpenApiCheckCommand),
		scheduleRun:
			(listOnly = false) =>
			async () =>
			async () => {
				const environment = Object.freeze({ ...process.env });

				let app: CommandApp | undefined;

				await createScheduleRunCommand(
					async () => {
						app = await boot();

						return app.schedule();
					},
					async () => {
						await app?.context.dispose();
					},
					{
						listOnly,
						scheduler: createScheduleRunOptions(environment),
						timeoutMs: resolveShutdownTimeoutMs(environment),
						ownerTimeoutMs: () => app?.config?.shutdownTimeoutMs,
						supervisorPid: resolveSupervisorPid(environment, process.ppid),
					},
				)();
			},
	};
}

/** The commands that boot the application of src/app.ts; none outside an application. */
function applicationCommands(config: StrataAppConfig): StrataCommandMap {
	return config.application ? applicationHandlers(config, applicationRuntime(config)) : {};
}

export type { ApplicationRuntime };
export { applicationCommands };
