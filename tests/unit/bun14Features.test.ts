import { describe, expect, test } from 'bun:test';

import { createApplication } from '@getstrata/core/runtime/application';
import { Schedule } from '@getstrata/core/scheduler/schedule';

import { createInProcessCronResource } from '../../src/bootstrap/inProcessCron';

describe('inProcessCron bootstrap', () => {
	test('native cron start/stop follows one canonical application owner', async () => {
		const descriptor = createInProcessCronResource(new Schedule(), {
			coordination: 'single-runner',
			redisUrl: '',
			namespace: 'test:schedule',
		});

		const app = createApplication({
			providers: [
				{
					name: 'cron',
					async setup(scope) {
						await scope.acquire(descriptor);
					},
				},
			],
		});

		expect(app.state.phase).toBe('constructed');
		const first = app.start();

		expect(app.start()).toBe(first);
		await first;
		const stopped = await app.stop();

		expect(stopped.successful).toBe(true);
		expect(await app.stop()).toBe(stopped);
	});
	test('cron refuses implicit coordination or namespace before native acquisition', () => {
		expect(() => createInProcessCronResource(new Schedule(), {} as never)).toThrow(
			'must be explicit',
		);
	});
});

describe('Bun 1.4 test scripts', () => {
	test('package.json exposes the parallel unit run', async () => {
		const pkg = await Bun.file(new URL('../../package.json', import.meta.url)).json();

		expect(pkg.scripts['unit:parallel']).toContain(
			'bun test --isolate=modules --parallel tests/unit',
		);
		expect(pkg.scripts['test:parallel']).toBeUndefined();
	});
});
