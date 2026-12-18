import {
	createDeferredServices,
	type ServiceContainerLike,
} from '@getstrata/core/contracts/container';
import { createServiceToken } from '@getstrata/core/contracts/token';
import type { JobFactory } from '@getstrata/core/queue/job';

import type { Job } from './index';

class JobRegistry {
	private readonly factories = new Map<string, JobFactory>();
	private readonly instances = new WeakMap<Job, string>();
	private readonly deferred = createDeferredServices(
		'Job services are unavailable: this job registry is not attached to an application container.',
	);

	/** Read-only application services: what factories and `JobContext.services` receive. */
	get services(): ServiceContainerLike {
		return this.deferred.services;
	}

	/** Bind the application container whose services jobs receive; once per registry. */
	attachServices(container: ServiceContainerLike): void {
		this.deferred.attach(container);
	}

	register(name: string, factory: JobFactory): void {
		this.factories.set(name, factory);
	}

	resolveName(job: Job): string | undefined {
		const tracked = this.instances.get(job);

		if (tracked) {
			return tracked;
		}

		const jobClass = job.constructor;

		const name = 'jobName' in jobClass ? jobClass.jobName : undefined;

		return typeof name === 'string' && name && this.has(name) ? name : undefined;
	}

	/** Admission must identify an unknown job without constructing or serializing it. */
	requireName(job: Job): string {
		const name = this.resolveName(job);

		if (name) {
			return name;
		}

		const jobClass = job.constructor;

		const declared = 'jobName' in jobClass ? jobClass.jobName : undefined;

		const fallback = jobClass.name || '<anonymous>';

		const label = typeof declared === 'string' && declared.trim() ? declared : fallback;

		throw new Error(
			'Job is not registered with the queue worker registry. ' +
				`Job: ${JSON.stringify(label)}. Register it with this application's job discovery or registry.`,
		);
	}

	track(name: string, job: Job): Job {
		this.instances.set(job, name);

		return job;
	}

	has(name: string): boolean {
		return this.factories.has(name);
	}

	create(name: string): Job | undefined {
		const factory = this.factories.get(name);

		if (!factory) {
			return undefined;
		}

		return factory(this.deferred.services);
	}

	names(): string[] {
		return [...this.factories.keys()];
	}
}

const QUEUE_JOB_REGISTRY_TOKEN = createServiceToken<JobRegistry>('core.queueJobRegistry');

export { JobRegistry, QUEUE_JOB_REGISTRY_TOKEN };
