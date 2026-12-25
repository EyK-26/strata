import { afterEach, expect, spyOn, test } from 'bun:test';

import type { AppModule } from '@getstrata/bootstrap/contracts';
import type { Application } from '@getstrata/core/contracts/application';
import { CORE_LOGGER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { resourceService, service } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';

import { type DefinedApplication, defineTestApplication } from '../helpers/definedApplication';

const fixtures: DefinedApplication[] = [];

const owners: Application[] = [];

afterEach(async () => {
	for (const owner of owners.splice(0)) {
		await owner.stop({ reason: 'TEST_DONE' });
	}

	for (const fixture of fixtures.splice(0)) {
		await fixture.cleanup();
	}
});

const Probe = createServiceToken<string>('probe');

const Failing = createServiceToken<string>('failing.probe');

async function fixture(modules: readonly AppModule[]) {
	const defined = await defineTestApplication(
		{ register: { modules, jobs: [], listeners: [] } },
		'module_providers',
	);

	fixtures.push(defined);

	return defined;
}

test('module services are built in dependency order, once for each boot', async () => {
	const trace: string[] = [];

	const Ledger = createServiceToken<string>('billing.ledger');

	const Report = createServiceToken<string>('reports.ledger');

	const ledger = service(Ledger, {
		create: () => {
			trace.push('ledger');

			return 'ledger';
		},
	});

	const report = service(Report, {
		dependencies: [Ledger, CORE_LOGGER_TOKEN],
		create: (entries) => {
			trace.push('report');

			return `report of ${entries}`;
		},
	});

	const { app, environment } = await fixture([
		{ name: 'reports', providers: [report] },
		{ name: 'pages' },
		{ name: 'billing', providers: [ledger] },
	]);

	const booted = await app.boot({ environment });

	owners.push(booted.application);
	expect(booted.context.container.resolve(Report)).toBe('report of ledger');
	expect(trace).toEqual(['ledger', 'report']);

	// Each boot builds its own application's services.
	const second = await app.boot({ environment });

	owners.push(second.application);
	expect(trace).toEqual(['ledger', 'report', 'ledger', 'report']);
});

test('HTTP startup rejects a failing module provider before socket admission and cleans its resource', async () => {
	let acquired = 0;

	let closed = 0;

	const { app, environment } = await fixture([
		{
			name: 'http-startup-probe',
			providers: [
				resourceService(Probe, {
					create: () => ({
						name: 'delayed-probe',
						async open() {
							await Promise.resolve();
							acquired++;

							return { ok: true, value: 'probe' };
						},
						close() {
							closed++;
						},
					}),
				}),
				resourceService(Failing, {
					dependencies: [Probe],
					create: () => ({
						name: 'failing-probe',
						open: () => ({
							ok: false,
							error: new Error('provider probe failed'),
							disposition: 'not-acquired',
						}),
						close() {},
					}),
				}),
			],
		},
	]);

	const serve = spyOn(Bun, 'serve');

	try {
		let owner: Application | undefined;

		const startup = app.boot({
			mode: 'http',
			environment,
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed: (application) => {
				owner = application;

				return undefined;
			},
		});

		await expect(startup).rejects.toThrow('provider probe failed');
		expect(serve).not.toHaveBeenCalled();
		expect({ acquired, closed }).toEqual({ acquired: 1, closed: 1 });
		expect(owner?.state.phase).toBe('failed');
	} finally {
		serve.mockRestore();
	}
});
