import { afterEach, describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';
import { CacheRepository } from '#core/cache/repository';
import type { ExecutionEnvelope } from '#core/contracts/application';
import type { ScopedPolicy } from '#core/contracts/persistence';
import type { TransactionSession } from '#core/database/session';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { language, setLanguages, t, withLanguage } from '#core/language/language';
import type { JobContext } from '#core/queue/index';
import {
	createQueueServices,
	type QueueInvocation,
	type QueueTenantResolver,
} from '#core/queue/queueServices';
import { currentTenant, runWithTenant } from '#core/tenant/tenantContext';

const invoke: QueueInvocation = async (_envelope, work) =>
	work({ database: {} as Parameters<Parameters<QueueInvocation>[1]>[0]['database'] });

const tenants = new Map([[5, { id: 5, slug: 'five' }]]);

const resolveTenant = async (id: number) => tenants.get(id) ?? null;

const services = (
	tenant?: ExecutionEnvelope['tenant'],
	resolver: QueueTenantResolver | null = resolveTenant,
	policy?: ScopedPolicy,
) =>
	createQueueServices({
		invoke: (envelope, work) => invoke(envelope, (ports) => work({ ...ports, policy })),
		...(resolver ? { resolveTenant: resolver } : {}),
		attemptEnvelope: () => ({
			kind: 'job',
			actor: { kind: 'system', policy: 'fixture.tenant-job' },
			...(tenant === undefined ? {} : { tenant }),
		}),
		recoveryEnvelope: () => ({
			kind: 'command',
			actor: { kind: 'system', policy: 'fixture.recovery' },
		}),
	});

const context = { jobId: 'job-1', attempt: 1 } as JobContext;

const job = { name: 'fixture.tenant-job', payload: {} };

describe('queue job tenant context', () => {
	test('invalid attempt envelopes quarantine before tenant lookup', () => {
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

	test('a job with a verified tenant runs inside that tenant', async () => {
		let observed: unknown;

		await services({ id: 5 }).runAttempt(job, context, async () => {
			observed = currentTenant();
		});

		expect(observed).toEqual({ id: 5, slug: 'five' });
	});

	test('a nested system job cannot inherit the ambient tenant cache partition', async () => {
		let observed: unknown = 'unset';

		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60000, maxEntries: 10 }),
		);

		await services({ id: 5 }).runAttempt(job, context, async () => {
			await cache.put('report', 'tenant five');
			await services().runAttempt(job, context, async (system) => {
				observed = currentTenant();
				expect(system.database).toBeDefined();
				expect(await cache.get('report')).toBeUndefined();
				await cache.put('report', 'system');
			});
			expect(currentTenant()?.id).toBe(5);
			expect(await cache.get('report')).toBe('tenant five');
		});
		expect(observed).toBeNull();
		expect(await cache.get('report')).toBe('system');
	});

	test('tenant-signed jobs write to their tenant cache partition', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await services({ id: 5 }).runAttempt(job, context, () => cache.put('report', 'tenant five'));

		expect(await cache.get('report')).toBeUndefined();
		expect(await runWithTenant({ id: 5, slug: 'five' }, () => cache.get('report'))).toBe(
			'tenant five',
		);
	});

	test('the job sees its verified tenant and can enter its database scope without a cast', async () => {
		const scopes: unknown[] = [];

		const policy = {
			run: (_selected: unknown, scope: unknown, work: (child: TransactionSession) => unknown) => {
				scopes.push(scope);

				return Promise.resolve(work({} as TransactionSession));
			},
		} as unknown as ScopedPolicy;

		let inScope: unknown;

		// The envelope carries only the id; the job gets the resolved tenant.
		await services({ id: 5 }, resolveTenant, policy).runAttempt(
			job,
			context,
			async (jobContext) => {
				expect(jobContext.tenant).toEqual({ id: 5, slug: 'five' });
				expect(jobContext.database).toBeUndefined();
				const { withTenantDatabase, tenant } = jobContext;

				if (!withTenantDatabase || !tenant) {
					throw new Error('database and tenant expected');
				}

				await withTenantDatabase(async () => {
					inScope = currentTenant()?.id;
				});
			},
		);

		expect(scopes).toEqual([{ kind: 'tenant', tenantId: 5 }]);
		expect(inScope).toBe(5);
	});

	test('a job without a tenant gets no tenant in its context', async () => {
		let observed: unknown = 'unset';

		await services().runAttempt(job, context, async (jobContext) => {
			observed = jobContext.tenant;
		});

		expect(observed).toBeUndefined();
	});

	test('a tenant the resolver cannot find fails the attempt before invocation', async () => {
		let handled = false;

		for (const resolver of [
			async () => null,
			async () => ({ id: 6, slug: 'six' }),
		] satisfies QueueTenantResolver[]) {
			await expect(
				services({ id: 5 }, resolver).runAttempt(job, context, async () => {
					handled = true;
				}),
			).rejects.toThrow('Queue job tenant could not be resolved.');
		}

		expect(handled).toBe(false);
	});

	test('the job runs as a detached tenant snapshot, not the resolver object', async () => {
		const shared = { id: 5, slug: 'five', metadata: { plan: 'pro' } };

		let observed: unknown[] = [];

		await services({ id: 5 }, async () => shared).runAttempt(job, context, async (jobContext) => {
			shared.id = 6;
			shared.metadata.plan = 'free';
			const active = currentTenant();

			observed = [active, jobContext.tenant === active, Object.isFrozen(active), active === shared];
		});

		expect(observed).toEqual([
			{ id: 5, slug: 'five', metadata: { plan: 'pro' } },
			true,
			true,
			false,
		]);
	});

	test('a resolver answer that is not a valid tenant is refused', async () => {
		for (const answer of [
			{ id: 5 },
			{ id: 5, slug: 'five', metadata: 'plan' },
			{ id: 5, slug: 'five', metadata: ['plan'] },
			[5],
		]) {
			await expect(
				services({ id: 5 }, async () => answer as never).runAttempt(job, context, async () => {}),
			).rejects.toThrow('Queue job tenant could not be resolved.');
		}
	});

	test('a tenant job without a resolver is refused', async () => {
		await expect(
			services({ id: 5 }, null).runAttempt(job, context, async () => {}),
		).rejects.toThrow('Queue jobs with a tenant require a tenant resolver.');
	});
});

describe('the language of a job', () => {
	const german = { tag: 'de', messages: { Home: 'Start' } };

	const czech = { tag: 'cs', messages: { Home: 'Domů' } };

	afterEach(() => setLanguages());

	/** What a job reads when it runs inside a German request, as the sync driver runs it. */
	async function inGermanRequest(tenant: ExecutionEnvelope['tenant'], fixed?: typeof german) {
		setLanguages({ files: [german, czech], fixed, vary: [] });
		const read: string[] = [];

		await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, language: fixed ? czech : german },
			async () => {
				await services(tenant).runAttempt(job, context, async () => {
					read.push(t('Home'));
					await withLanguage('de', async () => read.push(language()));
				});
				read.push(language());
			},
		);

		return read;
	}

	test.each([[undefined], [{ id: 5 }]])(
		"is not the request's, with the tenant %o",
		async (tenant) => {
			expect(await inGermanRequest(tenant)).toEqual(['Home', 'de', 'de']);
			expect(await inGermanRequest(tenant, german)).toEqual(['Start', 'de', 'cs']);
		},
	);
});
