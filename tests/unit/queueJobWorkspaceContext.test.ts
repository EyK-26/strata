import { afterEach, describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';
import { CacheRepository } from '#core/cache/repository';
import type { ExecutionEnvelope } from '#core/contracts/application';
import type { ScopedPolicy } from '#core/contracts/persistence';
import type { TransactionSession } from '#core/database/session';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { language, setLanguages, t, withLanguage } from '#core/language/language';
import type { JobContext } from '#core/queue/index';
import { createQueueServices, type QueueInvocation } from '#core/queue/queueServices';
import type { WorkspaceResolver } from '#core/workspace/requestWorkspace';
import { currentWorkspace, runWithWorkspace } from '#core/workspace/workspaceContext';

const invoke: QueueInvocation = async (_envelope, work) =>
	work({ database: {} as Parameters<Parameters<QueueInvocation>[1]>[0]['database'] });

const workspaces = new Map([[5, { id: 5, slug: 'five' }]]);

const resolveWorkspace = async (id: number) => workspaces.get(id) ?? null;

const services = (
	workspace?: ExecutionEnvelope['workspace'],
	resolver: WorkspaceResolver | null = resolveWorkspace,
	policy?: ScopedPolicy,
) =>
	createQueueServices({
		invoke: (envelope, work) => invoke(envelope, (ports) => work({ ...ports, policy })),
		...(resolver ? { resolveWorkspace: resolver } : {}),
		attemptEnvelope: () => ({
			kind: 'job',
			actor: { kind: 'system', policy: 'fixture.workspace-job' },
			...(workspace === undefined ? {} : { workspace }),
		}),
		recoveryEnvelope: () => ({
			kind: 'command',
			actor: { kind: 'system', policy: 'fixture.recovery' },
		}),
	});

const context = { jobId: 'job-1', attempt: 1 } as JobContext;

const job = { name: 'fixture.workspace-job', payload: {} };

describe('queue job workspace context', () => {
	test('invalid attempt envelopes quarantine before workspace lookup', () => {
		let resolved = 0;

		const invalid = services({ id: 0 }, async () => {
			resolved++;

			return null;
		});

		expect(
			invalid.admit(job, {
				jobId: 'invalid-attempt',
				signal: new AbortController().signal,
			}),
		).toEqual({ quarantine: 'QUEUE_ENVELOPE_INVALID' });
		expect(resolved).toBe(0);
	});

	test('a job with a verified workspace runs inside that workspace', async () => {
		let observed: unknown;

		await services({ id: 5 }).runAttempt(job, context, async () => {
			observed = currentWorkspace();
		});

		expect(observed).toEqual({ id: 5, slug: 'five' });
	});

	test('a nested system job cannot inherit the ambient workspace cache partition', async () => {
		let observed: unknown = 'unset';

		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60000, maxEntries: 10 }),
		);

		await services({ id: 5 }).runAttempt(job, context, async () => {
			await cache.put('report', 'workspace five');
			await services().runAttempt(job, context, async (system) => {
				observed = currentWorkspace();
				expect(system.database).toBeDefined();
				expect(await cache.get('report')).toBeUndefined();
				await cache.put('report', 'system');
			});
			expect(currentWorkspace()?.id).toBe(5);
			expect(await cache.get('report')).toBe('workspace five');
		});
		expect(observed).toBeNull();
		expect(await cache.get('report')).toBe('system');
	});

	test('workspace-signed jobs write to their workspace cache partition', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await services({ id: 5 }).runAttempt(job, context, () => cache.put('report', 'workspace five'));

		expect(await cache.get('report')).toBeUndefined();
		expect(await runWithWorkspace({ id: 5, slug: 'five' }, () => cache.get('report'))).toBe(
			'workspace five',
		);
	});

	test('the job sees its verified workspace and can enter its database scope without a cast', async () => {
		const scopes: unknown[] = [];

		const policy = {
			run: (_selected: unknown, scope: unknown, work: (child: TransactionSession) => unknown) => {
				scopes.push(scope);

				return Promise.resolve(work({} as TransactionSession));
			},
		} as unknown as ScopedPolicy;

		let inScope: unknown;

		// The envelope carries only the id; the job gets the resolved workspace.
		await services({ id: 5 }, resolveWorkspace, policy).runAttempt(
			job,
			context,
			async (jobContext) => {
				expect(jobContext.workspace).toEqual({ id: 5, slug: 'five' });
				expect(jobContext.database).toBeUndefined();
				const { withWorkspaceDatabase, workspace } = jobContext;

				if (!withWorkspaceDatabase || !workspace) {
					throw new Error('database and workspace expected');
				}

				await withWorkspaceDatabase(async () => {
					inScope = currentWorkspace()?.id;
				});
			},
		);

		expect(scopes).toEqual([{ kind: 'workspace', workspaceId: 5 }]);
		expect(inScope).toBe(5);
	});

	test('a job without a workspace gets no workspace in its context', async () => {
		let observed: unknown = 'unset';

		await services().runAttempt(job, context, async (jobContext) => {
			observed = jobContext.workspace;
		});

		expect(observed).toBeUndefined();
	});

	test('a workspace the resolver cannot find fails the attempt before invocation', async () => {
		let handled = false;

		for (const resolver of [
			async () => null,
			async () => ({ id: 6, slug: 'six' }),
		] satisfies WorkspaceResolver[]) {
			await expect(
				services({ id: 5 }, resolver).runAttempt(job, context, async () => {
					handled = true;
				}),
			).rejects.toThrow('Queue job workspace could not be resolved.');
		}

		expect(handled).toBe(false);
	});

	test('the job runs as a detached workspace snapshot, not the resolver object', async () => {
		const shared = { id: 5, slug: 'five', metadata: { plan: 'pro' } };

		let observed: unknown[] = [];

		await services({ id: 5 }, async () => shared).runAttempt(job, context, async (jobContext) => {
			shared.id = 6;
			shared.metadata.plan = 'free';
			const active = currentWorkspace();

			observed = [
				active,
				jobContext.workspace === active,
				Object.isFrozen(active),
				active === shared,
			];
		});

		expect(observed).toEqual([
			{ id: 5, slug: 'five', metadata: { plan: 'pro' } },
			true,
			true,
			false,
		]);
	});

	test('a resolver answer that is not a valid workspace is refused', async () => {
		for (const answer of [
			{ id: 5 },
			{ id: 5, slug: 'five', metadata: 'plan' },
			{ id: 5, slug: 'five', metadata: ['plan'] },
			[5],
		]) {
			await expect(
				services({ id: 5 }, async () => answer as never).runAttempt(job, context, async () => {}),
			).rejects.toThrow('Queue job workspace could not be resolved.');
		}
	});

	test('a workspace job without a resolver is refused', async () => {
		await expect(
			services({ id: 5 }, null).runAttempt(job, context, async () => {}),
		).rejects.toThrow('Queue jobs with a workspace require a workspace resolver.');
	});
});

describe('the language of a job', () => {
	const german = { tag: 'de', messages: { Home: 'Start' } };

	const czech = { tag: 'cs', messages: { Home: 'Domů' } };

	afterEach(() => setLanguages());

	/** What a job reads when it runs inside a German request, as the sync driver runs it. */
	async function inGermanRequest(workspace: ExecutionEnvelope['workspace'], fixed?: typeof german) {
		setLanguages({ files: [german, czech], fixed, vary: [] });
		const read: string[] = [];

		await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, language: fixed ? czech : german },
			async () => {
				await services(workspace).runAttempt(job, context, async () => {
					read.push(t('Home'));
					await withLanguage('de', async () => read.push(language()));
				});
				read.push(language());
			},
		);

		return read;
	}

	test.each([[undefined], [{ id: 5 }]])(
		"is not the request's, with the workspace %o",
		async (workspace) => {
			expect(await inGermanRequest(workspace)).toEqual(['Home', 'de', 'de']);
			expect(await inGermanRequest(workspace, german)).toEqual(['Start', 'de', 'cs']);
		},
	);
});
