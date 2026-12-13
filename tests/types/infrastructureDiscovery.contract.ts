import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import type { AppDefinition, ApplicationAuthServices } from '@getstrata/bootstrap';
/** Compiled against packed public declarations in every generated-app/compiler combination. */
import { discoverJobs, type JobManifestEntry } from '@getstrata/bootstrap/discoverJobs';
import { discoverListeners } from '@getstrata/bootstrap/discoverListeners';
import { discoverModels } from '@getstrata/bootstrap/discoverModels';
import { ensureModulesLoaded } from '@getstrata/bootstrap/discoverModules';
import { Job } from '@getstrata/core/queue';

class Declared extends Job {
	static override jobName = 'declared';
	async handle(): Promise<void> {}
}

export async function infrastructureContract(): Promise<void> {
	const manifest: readonly JobManifestEntry[] = [
		Declared,
		{ name: 'injected', create: () => new Declared() },
	];

	const choices: NonNullable<AppDefinition<ApplicationAuthServices>['discovery']> = {
		modules: [],
		jobs: manifest,
		listeners: [],
	};

	void choices;
	await discoverModels({ directory: 'models', manifest: [] });
	await ensureModulesLoaded({ directory: 'modules', manifest: [] });
	// @ts-expect-error Model discovery accepts the common options object.
	await discoverModels('models');
	// @ts-expect-error Module discovery uses directory, matching jobs/listeners/models.
	await ensureModulesLoaded({ modulesDir: 'modules' });
	const names: string[] = await discoverJobs(jobRegistry, { manifest });

	const declarations = await discoverListeners({
		manifest: [{ services: [], repositoryEffects: [] }],
	});

	const immutableServices: readonly unknown[] = declarations[0]?.services ?? [];

	void immutableServices;
	// @ts-expect-error Listener discovery accepts inert declarations, never registrar effects.
	await discoverListeners({ manifest: [async () => {}] });
	await ensureModulesLoaded({
		manifest: [{ name: 'app', providers: [{ name: 'service', boot: async () => {} }] }],
	});
	// @ts-expect-error Discovery must complete before its names are available.
	const synchronous: string[] = discoverJobs(jobRegistry);

	// @ts-expect-error A DI factory must return a framework job.
	const badFactory: JobManifestEntry = { name: 'bad', create: () => 1 };

	void names;
	void synchronous;
	void badFactory;
}
