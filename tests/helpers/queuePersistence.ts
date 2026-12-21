import type { ServiceDeclaration } from '@getstrata/core/contracts/services';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { failedJobRepository } from '@getstrata/core/queue/failedJobRepository';
import { createSystemQueueServices } from '@getstrata/core/queue/queueServices';
import { createApplication } from '@getstrata/core/runtime/application';

import {
	cleanupIsolatedPostgres,
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from './isolatedPostgres';

/**
 * A started application with a `failed_job` table in its own PostgreSQL database. Stopping the
 * application (or `close()`) drops the database.
 */
async function createQueuePersistenceFixture(declarations: readonly ServiceDeclaration[] = []) {
	const database = await createIsolatedPostgres('queue');

	let application: ReturnType<typeof createApplication> | undefined;

	try {
		const owner = createApplication({
			providers: [isolatedPostgresProvider(database)],
			services: [
				...createDatabaseBindings({
					default: 'test',
					connections: { test: isolatedConnection(database) },
					repositories: [failedJobRepository],
				}),
				...declarations,
			],
		});

		application = owner;
		await startIsolatedPostgresApplication(owner, [database]);
		const run = <T>(
			work: (
				database: import('@getstrata/core/database/session').DatabaseSession,
			) => T | Promise<T>,
		) => owner.run((scope) => work(scope.resolve(DATABASE_SESSION_TOKEN)));

		await run((db) =>
			db.execute({
				// The shape of migrations 0008, 0038, 0039, 0041 and 0044.
				text: 'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT NOT NULL,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
				params: [],
			}),
		);
		const invoke: import('@getstrata/core/queue/queueServices').QueueInvocation = (
			envelope,
			work,
			options,
		) =>
			owner.run(
				envelope,
				(scope) => work({ database: scope.resolve(DATABASE_SESSION_TOKEN) }, scope.context),
				options,
			);

		const services = createSystemQueueServices(invoke);

		/** Stops the application, which drops the database. */
		const close = () => owner.stop();

		return { application: owner, run, services, invoke, close };
	} catch (error) {
		const failures: unknown[] = [error];

		if (application) {
			try {
				const stopped = await application.stop();

				if (!stopped.successful) {
					failures.push(new Error('Queue fixture setup cleanup was not confirmed.'));
				}
			} catch (cleanup) {
				failures.push(cleanup);
			}
		}

		return cleanupIsolatedPostgres([database], {
			error:
				failures.length === 1 ? error : new AggregateError(failures, 'Queue fixture setup failed.'),
		});
	}
}

export { createQueuePersistenceFixture };

async function withQueuePersistence<T>(
	work: (fixture: Awaited<ReturnType<typeof createQueuePersistenceFixture>>) => T | Promise<T>,
): Promise<T> {
	const fixture = await createQueuePersistenceFixture();

	let value: T | undefined;

	const errors: unknown[] = [];

	try {
		value = await work(fixture);
	} catch (error) {
		errors.push(error);
	}
	try {
		const result = await fixture.close();

		if (!result.successful) {
			errors.push(new Error('Queue fixture application did not close cleanly.'));
		}
	} catch (error) {
		errors.push(error);
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length) {
		throw new AggregateError(errors, 'Queue fixture execution or cleanup failed.');
	}

	return value as T;
}

function overrideQueueRecorder(
	fixture: Awaited<ReturnType<typeof createQueuePersistenceFixture>>,
	recorder: {
		recordFailure(input: Parameters<typeof fixture.services.recordFailure>[0]): Promise<unknown>;
	},
) {
	return {
		...fixture.services,
		recordFailure: (input: Parameters<typeof fixture.services.recordFailure>[0]) =>
			fixture.invoke(
				{ kind: 'command', actor: { kind: 'system', policy: 'queue.test-recovery' } },
				() => recorder.recordFailure(input),
			) as ReturnType<typeof fixture.services.recordFailure>,
	};
}

export { overrideQueueRecorder, withQueuePersistence };
