/** Phase 6 of a boot: what the caller gets, read from the application that has started. */

import { CORE_FAILED_JOB_REPLAYER_TOKEN, QUEUE_TOKEN } from '#core/contracts/serviceTokens';
import type {
	ApplicationQueue,
	FailedJobReplayer,
	QueueCapabilities,
	QueueDispatcher,
} from '#core/queue/index';
import { QUEUE_JOB_REGISTRY_TOKEN } from '#core/queue/jobRegistry';

import { OUTBOX_TOKEN, URL_TOKEN } from '../applicationTokens';
import { createCommandScope } from '../commandScope';
import type { ModuleServices } from '../contracts';
import { servicesOver } from '../moduleServices';
import { maintenanceRights, pruneRows, pruningRules } from '../retention';
import { type ApplicationSchedule, createAppSchedule, openScheduledRuns } from '../schedule';
import { createSeedRunner } from '../seeding';

import type { BootstrappedApp, CommandBootstrappedApp } from './boot';
import {
	APPLICATION_AUDIT_EXPORT,
	APPLICATION_QUEUE,
	APPLICATION_QUEUE_SERVICES,
} from './services';
import type { Started } from './start';

/**
 * The capabilities of the queue bound to QUEUE_TOKEN. Failed jobs replay through the bound queue
 * only: a replacement that left the framework's replayer in place gets none rather than a replay
 * that bypasses it.
 */
function effectiveQueueCapabilities(
	framework: ApplicationQueue,
	dispatcher: QueueDispatcher,
	replayer: FailedJobReplayer,
): QueueCapabilities {
	const own = framework.capabilities;

	const replaced = dispatcher !== own.dispatcher && dispatcher !== framework;

	return Object.freeze({
		dispatcher,
		driver: own.driver,
		failedJobs: replaced && replayer === own.failedJobs ? undefined : replayer,
	});
}

/** What the application deletes by itself, and the connection that reaches all of it. */
function applicationPruning({ context, definition, env, persistence }: Started) {
	const { billing, webhooks } = definition.integrations;

	const accounts = Boolean(definition.accounts.accounts);

	return {
		invoke: persistence.operations ?? context.invoke,
		...pruningRules({ accounts, billing, webhooks }, env),
	};
}

/** The framework's tasks, then those of the modules and of `src/schedule.ts`. */
async function applicationSchedule(
	started: Started,
	provided: ModuleServices,
): Promise<ApplicationSchedule> {
	const { context, env, modules, persistence, schedule: own, services } = started;

	const { operations } = persistence;

	const schedule = createAppSchedule({
		environment: env,
		invoke: context.invoke,
		operations,
		auditExport: services.resolve(APPLICATION_AUDIT_EXPORT),
		pruning: applicationPruning(started),
	});

	for (const owner of [...modules, { schedule: own }]) {
		// Called on its owner, so a module's schedule can read `this`.
		await owner.schedule?.(schedule, provided);
	}

	return schedule;
}

/** What operator commands, seeds and the scheduler work through. */
function commandFields(
	started: Started,
): Omit<
	CommandBootstrappedApp,
	keyof ReturnType<typeof sharedFields> | 'mode' | 'outboxOperations' | 'operations'
> {
	const { auth, authEvents, context, dbOptions, definition, env, persistence, privileged } =
		started;

	const services = servicesOver(started.services.resolve);

	const access = {
		environment: env,
		invoke: context.invoke,
		accounts: definition.accounts.accounts,
		resolveWorkspace: started.requestWorkspace,
		linking: Object.freeze({
			target: (workspaceId: number, mechanism: 'oidc' | 'saml') =>
				auth.config.enterpriseLinkTarget?.(workspaceId, mechanism),
			events: authEvents,
		}),
	};

	return {
		models: started.models,
		unmetCapabilities: started.unmetCapabilities,
		services,
		commandScope: createCommandScope({ ...access, operations: persistence.operations }),
		seed: createSeedRunner({ ...access, workspaces: privileged !== undefined, services }),
		openScheduledRuns: () => openScheduledRuns(privileged ?? dbOptions),
		schedule: () => applicationSchedule(started, services),
		maintenanceRights: () => {
			const { credentials, records } = applicationPruning(started);

			return maintenanceRights([...credentials, ...records]);
		},
		prune: () => {
			const { invoke, credentials, records } = applicationPruning(started);

			return pruneRows([...credentials, ...records], {
				invoke,
				envelope: { kind: 'command', actor: { kind: 'system', policy: 'retention.prune' } },
			});
		},
	};
}

/** What every mode returns. */
function sharedFields(started: Started) {
	const { context, definition, env, options, persistence, services } = started;

	const queue = services.resolve(QUEUE_TOKEN);

	return {
		application: context.application,
		...(options.testing
			? {
					testTools: Object.freeze({
						environment: env,
						invoke: persistence.run,
						operations: persistence.operations,
						resolveWorkspace: definition.resolveWorkspace,
						accounts: definition.accounts.accounts,
						auth: started.auth,
						outbox: services.resolve(started.outbox),
						accountMailSent: started.accountMail.settled,
						http: started.answering,
					}),
				}
			: {}),
		auditExport: services.resolve(APPLICATION_AUDIT_EXPORT),
		invoke: context.invoke,
		outbox: services.resolve(OUTBOX_TOKEN),
		context,
		routes: started.routes,
		url: services.resolve(URL_TOKEN),
		config: started.config,
		queue,
		// A test that replaces the queue may replace its replayer too.
		queueCapabilities: effectiveQueueCapabilities(
			services.resolve(APPLICATION_QUEUE),
			queue,
			services.resolve(CORE_FAILED_JOB_REPLAYER_TOKEN),
		),
		queueServices: services.resolve(APPLICATION_QUEUE_SERVICES),
		registry: services.resolve(QUEUE_JOB_REGISTRY_TOKEN),
	};
}

export function bootResult(started: Started): BootstrappedApp {
	const fields = started.modeAssembly.fields({
		outbox: started.services.resolve(started.outbox),
		operations: started.persistence.operations,
	});

	return fields.mode === 'command'
		? { ...sharedFields(started), ...fields, ...commandFields(started) }
		: { ...sharedFields(started), ...fields };
}
