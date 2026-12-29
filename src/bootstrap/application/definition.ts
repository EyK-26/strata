import { join, resolve } from 'node:path';

import type { EnvSchema } from '#core/config/envSchema';
import type { PersistenceInvocation, SelectedSession } from '#core/contracts/persistence';
import type { ServiceDeclaration } from '#core/contracts/services';
import type { DatabaseSession } from '#core/database/session';
import { type ApplicationThrottles, validateThrottles } from '#core/http/throttleMiddleware';
import type { MailDriver } from '#core/mail/mailer';
import type { SampleOptions } from '#core/metrics/sampleCollector';
import type { DatabaseNotificationStore, NotificationChannels } from '#core/notifications/types';
import { findApplicationRoot } from '#core/runtime/appEnv';
import type { AuthEventLogger } from '#core/security/securityEvents';
import type { PostgresRuntimeGrants } from '#core/workspace/enableWorkspaceRls';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';

import { type AuthDefinition, definedAccounts } from '../auth/definedAccounts';
import { bootRefusal } from '../bootRefusal';
import type { AppModule } from '../contracts';
import { importApplicationFile, type RegisteredDeclarations } from '../discovery';
import type { IntegrationSelection } from '../integrations/compose';
import type { LanguageSetting } from '../language';
import type { ApplicationHttpExtensions } from '../persistenceContracts';
import { readDefinition } from '../router/define';

import type { BootMode, BootstrappedApp, BootstrappedAppFor } from './boot';
import { composeApplication, type ComposedApplication } from './compose';
import type { ApplicationDriverFactories } from './drivers';
import type { ApplicationLoggingOptions } from './logging';

type Environment = Readonly<Record<string, string | undefined>>;

/** How the application finds a request's workspace, which signed-in accounts must be members of. */
export interface ApplicationWorkspaces {
	/**
	 * Serve each workspace at `<slug>.<APP_URL host>`; the APP_URL host itself is workspace 1.
	 */
	readonly subdomains?: boolean;
	/**
	 * Custom domains: the workspace a hostname serves. Null falls through to `subdomains`, and
	 * without it answers 403. With neither, production serves workspace 1 on the APP_URL host.
	 */
	readonly publicHost?: (
		host: string,
		options: { readonly environment: Environment; readonly invoke: PersistenceInvocation },
	) => Promise<number | null>;
	/**
	 * Workspace metadata for SCIM, jobs and durable delivery. It replaces the built-in lookup, so it
	 * also owns refusing a suspended workspace.
	 */
	readonly resolve?: (database: SelectedSession, id: number) => Promise<WorkspaceContext | null>;
}

/** What `metrics` collects beside HTTP; the application supplies the read-only session. */
type ApplicationMetrics = {
	/** The jobs waiting in the application's Redis queue; the `sync` driver keeps none. */
	readonly queue?: boolean;
	readonly outbox?: Omit<SampleOptions, 'observeReadOnly'>;
	readonly failedJobs?: Omit<SampleOptions, 'observeReadOnly'>;
};

export interface ApplicationInput extends ApplicationDriverFactories, IntegrationSelection {
	/** The default of APP_NAME and APP_KEY_PREFIX: lower-case letters, digits and hyphens. */
	readonly name: string;
	/** `react` renders pages on the server; omitted, the application is an API. */
	readonly frontend?: 'react';
	/**
	 * Separate workspaces, isolated with row-level security: `true`, or how a request's workspace is
	 * found. `false` or omitted, there is one workspace.
	 */
	readonly workspaces?: boolean | ApplicationWorkspaces;
	/** Accounts and sign-in; without it no route may ask for a signed-in user. */
	readonly auth?: AuthDefinition;
	readonly routes?: {
		readonly api?: NonNullable<AppModule['routes']>;
		readonly web?: NonNullable<AppModule['webRoutes']>;
	};
	/** True, or the collectors to register, exposes metrics. */
	readonly metrics?: boolean | ApplicationMetrics;
	/** Where log lines go; an external sink is closed only with `closeSink: true`. */
	readonly logging?: ApplicationLoggingOptions & { readonly authEvents?: AuthEventLogger };
	readonly outbox?: {
		readonly maxAttempts?: number;
		/** The first delay; it doubles after each failure. */
		readonly retryDelayMs?: number;
	};
	readonly cache?: {
		/** Partition the cache by workspace; on by default with workspaces. */
		readonly workspaceScoped?: boolean;
		/** Forget a model's cached reads when it is written; on by default. */
		readonly invalidateOnModelWrite?: boolean;
	};
	/**
	 * The application's own route throttles by name, and `api.quota` to decide each caller's
	 * attempt limit on the API.
	 */
	readonly throttles?: ApplicationThrottles;
	/** With workspaces: the runtime role's privileges on the application's own tables. */
	readonly runtimeGrants?: PostgresRuntimeGrants;
	readonly health?: (database: DatabaseSession) => Promise<boolean>;
	readonly http?: ApplicationHttpExtensions;
	/** Additional application settings validated by preflight and by boot. */
	readonly environmentSchema?: EnvSchema;
	/**
	 * What `services.notifications` delivers with besides mail: the store of the `database`
	 * channel and the application's own channels by name.
	 */
	readonly notifications?: Readonly<{
		database?: DatabaseNotificationStore;
		channels?: NotificationChannels;
	}>;
	/**
	 * Declarations listed here instead of discovered under the application root, for bundled
	 * applications and tests. A listed kind is not discovered, even when the list is empty.
	 */
	readonly register?: RegisteredDeclarations;
	/** The language of every request, or what chooses it; see the files of `src/lang`. */
	readonly language?: LanguageSetting;
}

/** What `defineApplication` returns, and `src/app.ts` exports by default. */
export type ApplicationDefinition = Readonly<ApplicationInput>;

const DEFINITIONS = new WeakSet<object>();

function defineApplication(input: ApplicationInput): ApplicationDefinition {
	if (typeof input.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(input.name)) {
		throw new TypeError(
			`defineApplication: "name" must be lower-case letters, digits and hyphens, starting with a letter; got ${JSON.stringify(input.name)}.`,
		);
	}

	if (input.frontend !== undefined && input.frontend !== 'react') {
		throw new TypeError('defineApplication: "frontend" is "react" or left out.');
	}

	const { workspaces } = input;

	if (
		workspaces !== undefined &&
		typeof workspaces !== 'boolean' &&
		(typeof workspaces !== 'object' || workspaces === null || Array.isArray(workspaces))
	) {
		throw new TypeError('defineApplication: "workspaces" is true, false or its options.');
	}

	// Row-level security isolates what the signed-in user may see, so it needs accounts.
	if (workspaces && input.auth === undefined) {
		throw new TypeError('defineApplication: "workspaces" needs "auth".');
	}

	if (
		input.language !== undefined &&
		typeof input.language !== 'string' &&
		typeof input.language !== 'function'
	) {
		throw new TypeError('defineApplication: "language" must be a language tag or a function.');
	}

	const web = input.routes?.web;

	if (input.frontend !== 'react' && web && readDefinition(web).length > 0) {
		throw new TypeError(
			'defineApplication: "routes.web" holds pages, so it needs "frontend: \'react\'"; put API routes in "routes.api".',
		);
	}

	const definition = Object.freeze({
		...input,
		throttles: input.throttles === undefined ? undefined : validateThrottles(input.throttles),
	});

	DEFINITIONS.add(definition);

	return definition;
}

const APPLICATION_ENTRY = 'src/app.ts';

function assertDefinition(app: unknown): asserts app is ApplicationDefinition {
	if (typeof app !== 'object' || app === null || !DEFINITIONS.has(app)) {
		throw bootRefusal(
			`Expected the value of defineApplication(). Export it by default from ${APPLICATION_ENTRY}.`,
		);
	}
}

export interface ApplicationBootOptions<M extends BootMode = 'command'> {
	/** What the boot starts; a command boot starts no transport. */
	readonly mode?: M;
	/** The directory holding `src`; by default, the one above the working directory. */
	readonly root?: string;
	/** The complete environment of this boot; by default the process's. */
	readonly environment?: Environment;
	/** Apply pending migrations first. */
	readonly migrate?: boolean;
	/** Test tools, in a test database only. */
	readonly testing?: {
		readonly mail?: MailDriver;
		/** Told each notification after it was delivered. */
		readonly notified?: (
			recipient: import('#core/notifications/types').Notifiable,
			notification: import('#core/notifications/notification').Notification,
		) => void;
		/** Receives the log instead of the process streams. */
		readonly log?: import('#core/logging/logger').LogSink;
		readonly storage?: import('#core/storage/storage').Storage;
		/** Replace a registered service by its token. */
		readonly services?: readonly ServiceDeclaration[];
	};
}

const COMPOSED = new WeakMap<object, Map<string, ComposedApplication>>();

/** The root a programmatic call without one refers to: this definition must be its entry. */
async function ownRoot(app: ApplicationDefinition, environment: Environment): Promise<string> {
	const root = findApplicationRoot(process.cwd());

	const entry: unknown =
		root && (await importApplicationFile(root, APPLICATION_ENTRY, environment)).default;

	if (root === undefined || entry !== app) {
		throw bootRefusal(
			`Pass "root", the directory that holds ${APPLICATION_ENTRY}: no ${APPLICATION_ENTRY} above ${process.cwd()} exports this application by default.`,
		);
	}

	return root;
}

/** What a boot reads from the root unless `register` lists it. */
const DISCOVERED_AT_BOOT = [
	'models',
	'policies',
	'jobs',
	'listeners',
	'observers',
	'providers',
	'modules',
	'schedule',
	'languages',
] as const satisfies readonly (keyof RegisteredDeclarations)[];

/** A root without src/app.ts holds nothing to discover, which would otherwise pass unnoticed. */
async function assertRoot(app: ApplicationDefinition, root: string): Promise<void> {
	if (await Bun.file(join(root, APPLICATION_ENTRY)).exists()) {
		return;
	}

	const unlisted = DISCOVERED_AT_BOOT.filter((kind) => app.register?.[kind] === undefined);

	if (unlisted.length > 0) {
		throw bootRefusal(
			`No ${APPLICATION_ENTRY} in ${root}, so nothing can be discovered there. Pass "root", the directory that holds it, or list ${unlisted.join(', ')} under "register" in defineApplication.`,
		);
	}
}

/**
 * The application at `root`, ready to boot, check and migrate. Nothing is read or opened until
 * one of its methods runs.
 */
async function buildApplication(
	app: ApplicationDefinition,
	options: { readonly root?: string; readonly environment?: Environment } = {},
): Promise<ComposedApplication> {
	assertDefinition(app);

	const root =
		options.root === undefined
			? await ownRoot(app, options.environment ?? {})
			: resolve(options.root);

	await assertRoot(app, root);

	const composed = COMPOSED.get(app) ?? new Map<string, ComposedApplication>();

	COMPOSED.set(app, composed);
	let application = composed.get(root);

	if (!application) {
		application = composeApplication(app, { root });
		composed.set(root, application);
	}

	return application;
}

/** Boot the application: in command mode unless `mode` says otherwise, without migrating. */
async function bootApplication<M extends BootMode = 'command'>(
	app: ApplicationDefinition,
	options: ApplicationBootOptions<M> = {},
): Promise<BootstrappedAppFor<NoInfer<M>>> {
	return (await buildApplication(app, options)).boot<M>(options);
}

/** The account directory and account service token of the application. */
function accountsOf(app: ApplicationDefinition) {
	assertDefinition(app);

	const accounts = definedAccounts(app);

	if (!accounts) {
		throw new TypeError('This application has no auth, so it has no accounts.');
	}

	return Object.freeze({
		accounts: accounts.accounts,
		accountServices: accounts.token,
	});
}

export type { BootstrappedApp };
export { accountsOf, bootApplication, buildApplication, defineApplication, findApplicationRoot };
