/** How a boot's own services reach the database, before and after its application exists. */

import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createServiceToken, type ServiceResolver } from '#core/contracts/token';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { type LogWriter, runWithLogger } from '#core/logging/logger';
import { normalizeExecutionEnvelope } from '#core/runtime/application';

/** Work of the framework itself on the application's connection. */
export const FRAMEWORK_INVOKE = createServiceToken<PersistenceInvocation>('application.framework');

/** Work on the operations connection of an application with workspaces. */
export const OPERATIONS_INVOKE = createServiceToken<PersistenceInvocation>('application.operator');

export interface ApplicationPersistence {
	readonly run: PersistenceInvocation;
	/** The separately validated operations login; only an application with workspaces has one. */
	readonly operations: PersistenceInvocation | undefined;
	/** Looks up a workspace for the current request, and stops with it. */
	readonly workspaceLookup: PersistenceInvocation;
}

/** Each call goes to the invocation the application registered, so none works before it starts. */
export function createApplicationPersistence(
	services: ServiceResolver,
	logger: LogWriter,
	isolated: boolean,
): ApplicationPersistence {
	const run: PersistenceInvocation = (...args) => services.resolve(FRAMEWORK_INVOKE)(...args);

	const operations: PersistenceInvocation | undefined = isolated
		? (...args) => runWithLogger(logger, () => services.resolve(OPERATIONS_INVOKE)(...args))
		: undefined;

	const lookup = operations ?? run;

	return Object.freeze({
		run,
		operations,
		workspaceLookup(envelope, work, options) {
			const requestSignal = currentRequestMeta().request?.signal;

			if (!requestSignal) {
				return lookup(envelope, work, options);
			}

			const execution = normalizeExecutionEnvelope(envelope);

			const signal = execution.signal
				? AbortSignal.any([requestSignal, execution.signal])
				: requestSignal;

			return lookup({ ...execution, signal }, work, options);
		},
	} satisfies ApplicationPersistence);
}
