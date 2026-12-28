/** Phase 4 of a boot: every service of the application, declared and not yet created. */

import {
	CACHE_TOKEN,
	LOGGER_TOKEN,
	MAIL_TOKEN,
	NOTIFICATIONS_TOKEN,
	QUEUE_TOKEN,
} from '#core/contracts/serviceTokens';
import { resourceService, service, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { createDatabaseBindings, type DatabaseDefinition } from '#core/database/bindings';
import { createSqlOutboxBindings } from '#core/events/outbox/index';
import type { MailSender } from '#core/mail/mailer';
import { NotificationDispatcher } from '#core/notifications/dispatcher';
import type { Notification } from '#core/notifications/notification';
import type { Notifiable, Notifications } from '#core/notifications/types';

import {
	ENVIRONMENT_TOKEN,
	LINKS_TOKEN,
	OUTBOX_TOKEN,
	URL_TOKEN,
	WORKSPACES_TOKEN,
} from '../applicationTokens';
import type { AccountDirectoryDefinition } from '../auth/accountDirectory';
import type { ObservedAccountMailDispatcher } from '../auth/mailDispatcher';
import { createDatabaseReadinessBindings, createWorkspaceSchemaCheck } from '../databaseReadiness';
import { LISTENER_SERVICES_TOKEN } from '../eventBusToken';
import { createHealthProbeBindings } from '../health';
import { createModelCacheInvalidationEffects } from '../listeners/invalidateCacheOnModelWrite';
import { servicesOver } from '../moduleServices';
import { linkMethod, routeUrls } from '../router/registry';
import { createWorkspaceService } from '../workspaceService';

import { APPLICATION_OWNER } from './context';
import type { ApplicationInput } from './definition';
import { httpSettings } from './httpSettings';
import { describedOnly } from './inspection';
import type { Prepared } from './prepare';
import { schemaHealth } from './schemaHealth';
import { createApplicationServices, createFrameworkServices } from './services';

export interface Assembled extends Prepared {
	/** The outbox of the application, which a mode's transport and commands work on. */
	readonly outbox: ReturnType<typeof createSqlOutboxBindings>['token'];
	readonly declarations: readonly ServiceDeclaration[];
}

/**
 * The account columns' cipher, bound once at first use: its readers, and what the account model and
 * the encrypted `users.email` column know about this application.
 */
function accountColumns(
	accounts: AccountDirectoryDefinition | undefined,
	environment: Readonly<Record<string, string | undefined>>,
) {
	if (!accounts) {
		return undefined;
	}

	let bound: ReturnType<AccountDirectoryDefinition['bindEmails']> | undefined;

	const read = () => {
		bound ??= accounts.bindEmails(environment);

		return bound;
	};

	const storage: DatabaseDefinition['accounts'] = {
		model: accounts.models.user,
		encryptEmail: accounts.encryptEmail,
		emailWhere: (email) => read().emailWhere(email),
		...(accounts.workspaces ? { inAccount: accounts.inAccount } : {}),
	};

	return { read, storage };
}

function notifications(
	mail: MailSender,
	settings: ApplicationInput['notifications'],
	sent: ((recipient: Notifiable, notification: Notification) => void) | undefined,
): Notifications {
	const dispatcher = new NotificationDispatcher(
		mail,
		settings?.database ?? null,
		settings?.channels,
	);

	return Object.freeze({
		async send(recipient: Notifiable, notification: Notification) {
			await dispatcher.send(recipient, notification);
			sent?.(recipient, notification);
		},
	});
}

const ACCOUNT_MAIL = createServiceToken<ObservedAccountMailDispatcher>('app.account-mail');

/**
 * What the framework publishes under a token of its own, so that services of the application can
 * depend on it. The queue, the event bus and the logger are in `createApplicationServices`.
 */
function publicServices(
	prepared: Prepared,
	columns: ReturnType<typeof accountColumns>,
): readonly ServiceDeclaration[] {
	const { accountMail, auth, config, definition, drivers, env, options, services, workspaceHosts } =
		prepared;

	const workspaces = definition.workspaces;

	return [
		service(ENVIRONMENT_TOKEN, { create: () => env }),
		service(URL_TOKEN, { create: () => routeUrls(() => services) }),
		service(LINKS_TOKEN, {
			create: () =>
				Object.freeze({
					secret: auth.config.signatureSecret,
					appUrl: config.appUrl,
					linkMethod: (name: string) => linkMethod(services, name),
					...(workspaces ? { workspaceOrigin: prepared.workspaceOrigin } : {}),
				}),
		}),
		service(WORKSPACES_TOKEN, {
			create: () =>
				createWorkspaceService({
					workspaces,
					appUrl: config.appUrl,
					selection: workspaceHosts,
					emailVerification: auth.config.emailVerification !== false,
					storedColumns: columns?.read,
				}),
		}),
		service(LISTENER_SERVICES_TOKEN, { create: () => servicesOver(services.resolve) }),
		service(MAIL_TOKEN, { create: () => drivers.mail }),
		// Sent after the answers, so a stop waits for it: the requests are over by then, and the
		// logger is still open.
		resourceService(ACCOUNT_MAIL, {
			dependencies: [LOGGER_TOKEN],
			create: () => ({
				name: 'app.account-mail',
				open: () => ({ ok: true, value: accountMail }),
				flush: (sending) => sending.settled(),
				close: () => undefined,
			}),
		}),
		service(NOTIFICATIONS_TOKEN, {
			dependencies: [MAIL_TOKEN],
			create: (mail) => notifications(mail, definition.notifications, options.testing?.notified),
		}),
	];
}

/** The connections, the models over them and the checks that read them. */
function databaseServices(
	prepared: Prepared,
	columns: ReturnType<typeof accountColumns>,
	preparation: Assembled['outbox'],
): readonly ServiceDeclaration[] {
	const { dbOptions, definition, env, inspecting, operationsDatabase, models, options, services } =
		prepared;

	const inspectWorkspaceSchema = definition.workspaces
		? createWorkspaceSchemaCheck(env, definition.runtimeGrants)
		: undefined;

	// A cached read of a model is forgotten when the model is written.
	const invalidation =
		definition.cache.invalidateOnModelWrite === false
			? []
			: [
					createModelCacheInvalidationEffects(
						prepared.modules,
						{ cache: CACHE_TOKEN, queue: QUEUE_TOKEN },
						models,
					),
				];

	const listeners = [...invalidation, ...prepared.listeners];

	return [
		...createHealthProbeBindings({
			invoke: prepared.persistence.run,
			redisUrl: env.REDIS_URL,
			available: () => services.resolve(APPLICATION_OWNER).state.phase === 'ready',
			schemaCheck: schemaHealth(prepared, inspectWorkspaceSchema),
		}),
		...(inspecting
			? []
			: createDatabaseReadinessBindings(
					{ ...env, APP_DATABASE_URL: dbOptions.url },
					inspectWorkspaceSchema,
				)),
		...listeners.flatMap((declaration) => declaration.services),
		...createDatabaseBindings({
			main: dbOptions,
			operations: operationsDatabase,
			preparation: [preparation],
			models,
			accounts: columns?.storage,
			fieldKeys: () => resolveFieldEncryptionKeyring(env)?.keyring,
			modelEffects: [
				...listeners.flatMap((declaration) => declaration.modelEffects),
				...(options.persistence?.modelEffects ?? []),
			],
		}),
	];
}

export function buildServices(prepared: Prepared): Assembled {
	const { definition, env, inspecting, options, persistence, services } = prepared;

	const { integrations } = definition;

	const outbox = createSqlOutboxBindings({
		invoke: persistence.run,
		operations: persistence.operations && {
			connection: 'operations',
			invoke: persistence.operations,
		},
		connection: 'main',
		workspaces: definition.workspaces,
		listeners: prepared.durableListeners,
		maxAttempts: definition.outbox.maxAttempts,
		retryDelayMs: definition.outbox.retryDelayMs,
		services,
		resolveWorkspace: definition.resolveWorkspace,
	});

	const columns = accountColumns(definition.accounts.accounts, env);

	return Object.freeze({
		...prepared,
		outbox: outbox.token,
		declarations: Object.freeze([
			...(inspecting ? prepared.providers.map(describedOnly) : prepared.providers),
			...(options.services ?? []),
			...outbox.services,
			service(OUTBOX_TOKEN, {
				dependencies: [outbox.token],
				create: (outbox) => outbox.asPublisher(),
			}),
			...publicServices(prepared, columns),
			...createFrameworkServices({
				definition,
				serving: prepared.mode === 'http',
				env,
				frontend: prepared.frontendMode,
				auth: prepared.auth,
				appConfig: prepared.config,
				workspaceSelection: prepared.workspaceHosts,
				http: httpSettings(prepared),
				responsePolicy: prepared.responsePolicy,
				policies: prepared.policies,
				services,
			}),
			...createApplicationServices(env, persistence.run, {
				workspaces: definition.workspaces,
				operations: persistence.operations,
				resolveWorkspace: definition.resolveWorkspace,
				jobs: prepared.jobs,
				services,
				config: prepared.serviceConfig,
				logging: prepared.logging,
				storage: prepared.drivers.storage,
				billing: integrations.billing,
				plans: integrations.plans,
				webhooks: integrations.webhooks,
			}),
			...databaseServices(prepared, columns, outbox.token),
		]),
	});
}
