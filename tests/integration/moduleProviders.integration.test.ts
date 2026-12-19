import { afterEach, expect, spyOn, test } from 'bun:test';

import type { AppModule, ServiceProvider } from '@getstrata/bootstrap/contracts';
import { CORE_CACHE_TOKEN } from '@getstrata/core/cache/tokens';
import type { Application } from '@getstrata/core/contracts/application';
import { CORE_LOGGER_TOKEN } from '@getstrata/core/contracts/serviceTokens';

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

async function fixture(
	modules: readonly AppModule[],
	createContextProviders?: () => readonly ServiceProvider[],
) {
	const defined = await defineTestApplication(
		{
			discovery: { modules, jobs: [], listeners: [] },
			...(createContextProviders ? { createContextProviders } : {}),
		},
		'module_providers',
	);

	fixtures.push(defined);

	return defined;
}

test('module providers run after the framework providers, in module order, before context providers', async () => {
	const trace: string[] = [];

	const traced = (name: string): ServiceProvider => ({
		name,
		register({ container }) {
			// The framework's own providers have registered their services already.
			expect(container.has(CORE_CACHE_TOKEN)).toBe(true);
			expect(container.has(CORE_LOGGER_TOKEN)).toBe(true);
			trace.push(`${name}.register`);
		},
		boot() {
			trace.push(`${name}.boot`);
		},
	});

	const { app, environment } = await fixture(
		[
			{ name: 'billing', providers: [traced('first')] },
			{ name: 'pages' },
			{ name: 'reports', providers: [traced('second')] },
		],
		() => [traced('context')],
	);

	const booted = await app.bootstrapApp({ environment });

	owners.push(booted.application);
	expect(trace).toEqual([
		'first.register',
		'second.register',
		'context.register',
		'first.boot',
		'second.boot',
		'context.boot',
	]);

	// Each boot runs the providers again, for its own application only.
	const second = await app.bootstrapApp({ environment });

	owners.push(second.application);
	expect(trace.slice(6)).toEqual(trace.slice(0, 6));
});

test('HTTP startup rejects a failing module provider before socket admission and cleans its resource', async () => {
	let acquired = 0;

	let closed = 0;

	const { app, environment } = await fixture([
		{
			name: 'http-startup-probe',
			providers: [
				{
					name: 'delayed-probe',
					register({ onCleanup }) {
						acquired++;
						onCleanup(() => {
							closed++;
						});
					},
					async boot() {
						await Promise.resolve();
						throw new Error('provider probe failed');
					},
				},
			],
		},
	]);

	const serve = spyOn(Bun, 'serve');

	try {
		let owner: Application | undefined;

		const startup = app.createAppServer({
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
