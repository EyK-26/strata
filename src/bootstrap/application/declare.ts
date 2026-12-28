/** Phase 2 of a boot: what the application's files declare, and who may sign in to it. */

import type { Policy } from '#core/auth/policy';
import { MAIL_TOKEN } from '#core/contracts/serviceTokens';
import type { ServiceDeclaration } from '#core/contracts/services';
import type { DatabaseDefinition } from '#core/database/bindings';
import type { DurableListener } from '#core/events/outbox/index';

import { createWorkspaceRunner } from '../auth/mailDispatcher';
import type { AppModule } from '../contracts';
import { type JobManifestEntry, partitionListeners, type ScheduleDefinition } from '../discovery';
import { applicationCredentialAdmission } from '../httpThrottles';
import { installLanguages } from '../language';
import type { ListenerDeclarations } from '../listeners';
import { composeModuleModels } from '../moduleComposition';
import { resourceTokenAbilities } from '../router/define';

import { type ApplicationAuthServices, createBootAuth } from './accountServices';
import type { Configured } from './configure';
import { declaredPolicies } from './policy';

/** Everything the application and its modules declare, checked before anything is opened. */
export interface Declared extends Configured {
	readonly modules: readonly AppModule[];
	/** The application's, the framework's account models and the modules'. */
	readonly models: NonNullable<DatabaseDefinition['models']>;
	readonly policies: ReadonlyMap<string, Policy>;
	/** The services of `src/providers` and of the modules. */
	readonly providers: readonly ServiceDeclaration[];
	readonly listeners: readonly ListenerDeclarations[];
	readonly durableListeners: readonly DurableListener[];
	readonly jobs: readonly JobManifestEntry[];
	readonly schedule: ScheduleDefinition | undefined;
	readonly auth: ApplicationAuthServices;
}

export async function declare(configured: Configured): Promise<Declared> {
	const { definition, env, logger, persistence, services } = configured;

	const { integrations } = definition;

	const files = await definition.files.all(
		env,
		(message) => logger.warn(message),
		integrations.jobs,
	);

	const { modules } = files;

	// Every mode: jobs, commands and mails speak the application's language too.
	installLanguages({
		files: files.languages,
		setting: definition.language,
		cookies: configured.cookies,
		logger,
	});

	const listeners = partitionListeners(files.listeners);

	return Object.freeze({
		...configured,
		modules,
		models: composeModuleModels(files.models, modules),
		policies: declaredPolicies([
			['the application', files.policies],
			...modules.map((module) => [`module "${module.name}"`, module.policies ?? []] as const),
		]),
		providers: [...files.providers, ...modules.flatMap((module) => module.providers ?? [])],
		listeners: listeners.inProcess,
		durableListeners: [...integrations.listeners, ...listeners.durable],
		jobs: files.jobs,
		schedule: files.schedule,
		// After the modules, whose abilities join those a role holds.
		auth: createBootAuth(definition, {
			resourceAbilities: resourceTokenAbilities(definition.routes.api),
			modules,
			env,
			production: configured.production,
			deferProviderSettings: configured.mode !== 'http',
			authEvents: configured.authEvents,
			credentialAdmission: applicationCredentialAdmission(services, configured.responsePolicy),
			resolveWorkspace: configured.requestWorkspace,
			dispatchAccountMail: configured.accountMail,
			runInWorkspace: createWorkspaceRunner(persistence.run),
			mail: { send: (message) => services.resolve(MAIL_TOKEN).send(message) },
			workspaceOrigin: configured.workspaceOrigin,
		}),
	});
}
