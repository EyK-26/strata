/**
 * A small application for the queue, schedule and worker commands: one job that records its runs
 * in `queue_effects`, and one scheduled task. It is built as an application would build it, so
 * the published commands run in a directory whose src/app.ts exports it.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineAccountModel, field } from '#core/database/modelAuthoring';
import { Job, type JobContext } from '#core/queue/index';

import {
	type ApplicationInput,
	defineApplication,
} from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import type { AuthDefinition } from '../../src/bootstrap/auth/definedAccounts';

/** The context of every run of `RecordRunJob` in this process. */
const recordedRuns: JobContext[] = [];

class RecordRunJob extends Job<{ id: number; fail?: boolean }> {
	static override readonly jobName = 'queue-application.record-run';
	override readonly maxAttempts = 1;

	override async handle(payload: { id: number; fail?: boolean }, context?: JobContext) {
		if (!context?.database) {
			throw new Error('RecordRunJob needs the application database.');
		}

		recordedRuns.push(context);

		if (payload.fail) {
			throw new Error('record-run failure sentinel');
		}

		await context.database.execute({
			text: 'INSERT INTO queue_effects VALUES ($1)',
			params: [payload.id],
		});
	}
}

function queueApplication<A extends AuthDefinition | undefined = undefined>(
	input: Pick<ApplicationInput<A>, 'tenancy' | 'auth' | 'register' | 'logging'> = {},
) {
	return defineApplication<A>({
		name: 'queue-application',
		tenancy: input.tenancy,
		auth: input.auth,
		logging: input.logging,
		register: {
			modules: [],
			models: [],
			policies: [],
			listeners: [],
			providers: [],
			jobs: [RecordRunJob],
			schedule: (schedule) => {
				schedule.command('* * * * *', 'record-run', () => console.log('record-run ran'));
			},
			...input.register,
		},
	});
}

class Account extends defineAccountModel({ fields: { tenant_id: field.number() } }) {}

/** The same application with workspaces under row-level security, which needs accounts. */
const rlsQueueApplication = queueApplication({
	tenancy: 'rls',
	auth: defineAuth({ model: Account, mfa: false }),
});

/** A directory whose src/app.ts exports the application, for the `strata` commands. */
async function createQueueApplicationRoot(tenancy?: 'rls') {
	const root = await mkdtemp(join(tmpdir(), 'strata-queue-application-'));

	const helper = JSON.stringify(import.meta.path);

	await mkdir(join(root, 'src'), { recursive: true });
	await writeFile(
		join(root, 'src/app.ts'),
		tenancy === 'rls'
			? `import { rlsQueueApplication as app } from ${helper};\n\nexport default app;\n`
			: `import { queueApplication } from ${helper};\n\nexport default queueApplication();\n`,
	);

	return { root, remove: () => rm(root, { recursive: true, force: true }) };
}

export {
	createQueueApplicationRoot,
	queueApplication,
	RecordRunJob,
	recordedRuns,
	rlsQueueApplication,
};
