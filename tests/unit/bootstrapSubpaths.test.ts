import { describe, expect, test } from 'bun:test';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const BOOTSTRAP_DIST = join(process.cwd(), 'packages/strata-bootstrap/dist');

describe('@getstrata/bootstrap published subpaths', () => {
	test('web/routing exports route helpers', async () => {
		const routing = await import(join(BOOTSTRAP_DIST, 'entries/web/routing.js'));

		expect(typeof routing.routeParams).toBe('function');
		expect('createRouteKernel' in routing).toBe(false);
		expect(typeof routing.wrapSecuredRouteModelByKey).toBe('function');
	});

	test('the root re-exports scheduler error classes at runtime with core identity', async () => {
		const bootstrap = await import(join(BOOTSTRAP_DIST, 'index.js'));

		const scheduler = await import('@getstrata/core/scheduler/schedule');

		for (const name of ['SchedulerRunError', 'SchedulerLeaseLostError'] as const) {
			expect(typeof bootstrap[name]).toBe('function');
			expect(bootstrap[name]).toBe(scheduler[name]);
		}

		const due = new scheduler.Schedule().command('* * * * *', 'failing task', () => {
			throw new Error('task failure');
		});

		const failure = await scheduler
			.runDueScheduledTasks(due, new Date(), {
				coordination: 'single-runner',
				namespace: 'test:schedule',
			})
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(bootstrap.SchedulerRunError);
	});

	test('web/forms exports parseFormBody', async () => {
		const forms = await import(join(BOOTSTRAP_DIST, 'entries/web/forms.js'));

		expect(typeof forms.parseFormBody).toBe('function');
	});

	test('cache/modelCacheTags exports tag helpers', async () => {
		const tags = await import(join(BOOTSTRAP_DIST, 'entries/cache/modelCacheTags.js'));

		expect(typeof tags.cacheTagsForModelWrite).toBe('function');
		expect(typeof tags.discoverModelTableNames).toBe('function');
	});

	test('routePlan retrieves immutable owned metadata across separately bundled entries', async () => {
		const plan = await import(join(BOOTSTRAP_DIST, 'entries/routePlan.js'));

		const web = await import(join(BOOTSTRAP_DIST, 'entries/createWebRoutes.js'));

		const contracts = await import(join(BOOTSTRAP_DIST, 'entries/contracts.js'));

		const routes = web.createWebRoutes(
			{ container: new contracts.ServiceContainer() },
			{ modules: [] },
		);

		const inventory = plan.getRouteInventory(routes);

		expect(inventory.some((route: { path: string }) => route.path === '/assets/*')).toBe(true);
		const composed = plan.composeRouteMaps(routes, {
			'/unrelated': { POST: () => new Response() },
		});

		expect(plan.getRouteInventory(composed)).toHaveLength(inventory.length + 1);
		expect(plan.getRouteInventory(routes)).toBe(inventory);
		expect(Object.isFrozen(inventory)).toBe(true);
		expect(Object.keys(routes)).not.toContain('inventory');
	});

	test('events and viewProvider export the bindings defineApp documents', async () => {
		const events = await import(join(BOOTSTRAP_DIST, 'entries/events.js'));

		const view = await import(join(BOOTSTRAP_DIST, 'entries/viewProvider.js'));

		expect(events.APPLICATION_EVENT_BUS_TOKEN).toBeDefined();
		expect(typeof events.createEventsProvider).toBe('function');
		expect(typeof view.createViewProvider).toBe('function');
	});

	test('the provider-based startup subpaths are not shipped', async () => {
		for (const removed of ['context', 'dependencies', 'providers']) {
			expect(await Bun.file(join(BOOTSTRAP_DIST, `entries/${removed}.js`)).exists()).toBe(false);
		}
	});

	test('secretsGuard exports assertProductionSecrets without app domain or config', async () => {
		const secretsGuard = await import(join(BOOTSTRAP_DIST, 'entries/secretsGuard.js'));

		const source = await readFile(join(BOOTSTRAP_DIST, 'entries/secretsGuard.js'), 'utf8');

		expect(typeof secretsGuard.assertProductionSecrets).toBe('function');
		expect(source).not.toContain('src/domain');
		expect(source).not.toContain('src/config');
	});

	test('discoverModules exports discovery helpers', async () => {
		const discover = await import(join(BOOTSTRAP_DIST, 'entries/discoverModules.js'));

		expect(typeof discover.createModuleDiscovery).toBe('function');
		expect(typeof discover.ensureModulesLoaded).toBe('function');
		expect('discoverModules' in discover).toBe(false);
		expect('configureModulesDirectory' in discover).toBe(false);
	});

	test('discoverListeners exports listener registrars', async () => {
		const listeners = await import(join(BOOTSTRAP_DIST, 'entries/discoverListeners.js'));

		expect(typeof listeners.discoverListeners).toBe('function');
	});

	test('discoverJobs exports job discovery', async () => {
		const jobs = await import(join(BOOTSTRAP_DIST, 'entries/discoverJobs.js'));

		expect(typeof jobs.discoverJobs).toBe('function');
	});

	test('buildModuleRoutes exports module route builder', async () => {
		const routes = await import(join(BOOTSTRAP_DIST, 'entries/buildModuleRoutes.js'));

		expect(typeof routes.buildModuleRoutes).toBe('function');
	});

	test('buildWebModuleRoutes exports web module route builder', async () => {
		const routes = await import(join(BOOTSTRAP_DIST, 'entries/buildWebModuleRoutes.js'));

		expect(typeof routes.buildWebModuleRoutes).toBe('function');
	});

	test('contracts types re-export @getstrata/core without duplicating container classes', async () => {
		const contractsTypes = await readFile(join(BOOTSTRAP_DIST, 'bootstrap/contracts.d.ts'), 'utf8');

		expect(contractsTypes).toContain('@getstrata/core/contracts/container');
		expect(contractsTypes).toContain('@getstrata/core/contracts/di');
		await expect(access(join(BOOTSTRAP_DIST, 'core'))).rejects.toThrow();
	});
});
