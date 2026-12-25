/** Compiled against packed public declarations in every generated-app case. */
import type { JobManifestEntry } from '@getstrata/bootstrap';
import type { ApplicationDefinition } from '@getstrata/bootstrap/application';
import { Job } from '@getstrata/core/queue';

class Declared extends Job {
	static override jobName = 'declared';
	async handle(): Promise<void> {}
}

export function registrationContract(): void {
	const jobs: readonly JobManifestEntry[] = [
		Declared,
		{ name: 'injected', create: () => new Declared() },
	];

	const register: NonNullable<ApplicationDefinition['register']> = {
		modules: [],
		jobs,
		listeners: [],
	};

	// @ts-expect-error A job factory must return a framework job.
	const badFactory: JobManifestEntry = { name: 'bad', create: () => 1 };

	// @ts-expect-error A listener is an inert declaration, never a registrar callback.
	const badListeners: NonNullable<ApplicationDefinition['register']> = { listeners: [() => {}] };

	void register;
	void badFactory;
	void badListeners;
}
