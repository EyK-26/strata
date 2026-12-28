/** What the files of an application declare, read from its root or from `register`. */

import type { AppModule } from '../contracts';
import {
	discover,
	type DiscoverOptions,
	type Found,
	type JobManifestEntry,
	misplacedDirectories,
	type RegisteredDeclarations,
} from '../discovery';
import { SYSTEM_JOB_NAMES } from '../queue/defaultJobs';

import type { ApplicationAccounts } from './accountServices';

/** The declarations without the places they came from. */
function values<T>(found: readonly Found<T>[]): T[] {
	return found.map(({ value }) => value);
}

export function applicationFiles(
	root: string,
	register: RegisteredDeclarations,
	accountModels: ApplicationAccounts['models'],
) {
	let pendingModules: Promise<readonly AppModule[]> | undefined;

	/** The modules, by folder name or as listed; a failed load is tried again by the next call. */
	function modules(options: DiscoverOptions): Promise<readonly AppModule[]> {
		pendingModules ??= discover('modules', root, { ...options, register })
			.then((found) => Object.freeze(values(found)))
			.catch((error: unknown) => {
				pendingModules = undefined;
				throw error;
			});

		return pendingModules;
	}

	/** The application's models, then the account models it did not declare itself. */
	async function models(options: DiscoverOptions) {
		const declared = values(await discover('models', root, { ...options, register }));

		return accountModels?.(declared) ?? declared;
	}

	/** Every declaration, each file loaded and checked on its own. */
	async function all(
		environment: Readonly<Record<string, string | undefined>>,
		warn: (message: string) => void,
		integrationJobs: readonly JobManifestEntry[],
	) {
		const options = { environment, register, warn };

		const declaredModels = await models(options);

		const providers = values(await discover('providers', root, options));

		const loaded = await modules(options);

		const declaredBy = <T>(list: (module: AppModule) => readonly T[] | undefined): Found<T>[] =>
			loaded.flatMap((module) =>
				(list(module) ?? []).map((value) => ({ value, location: `module "${module.name}"` })),
			);

		const policies = values(
			await discover('policies', root, {
				...options,
				more: declaredBy((module) => module.policies),
			}),
		);

		const listeners = [
			...values(
				await discover('listeners', root, {
					...options,
					more: declaredBy((module) => module.listeners),
				}),
			),
			...values(await discover('observers', root, options)),
		];

		const jobs = values(
			await discover('jobs', root, {
				...options,
				more: [
					...integrationJobs.map((value) => ({ value, location: 'an integration' })),
					...declaredBy((module) => module.jobs),
				],
				taken: new Map(SYSTEM_JOB_NAMES.map((name) => [name, 'the framework'])),
			}),
		);

		const [schedule] = values(await discover('schedule', root, options));

		const languages = values(await discover('languages', root, options));

		for (const message of await misplacedDirectories(root)) {
			warn(message);
		}

		return {
			models: declaredModels,
			policies,
			providers,
			modules: loaded,
			listeners,
			jobs,
			schedule,
			languages,
		};
	}

	return Object.freeze({ modules, models, all });
}

export type ApplicationFiles = ReturnType<typeof applicationFiles>;
