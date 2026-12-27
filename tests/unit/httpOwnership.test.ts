import { expect, test } from 'bun:test';

import {
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	LOGGER_TOKEN,
} from '#core/contracts/serviceTokens';
import { resourceService, valueService } from '#core/contracts/services';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { appLogger } from '#core/logging/logger';

import { httpOwnershipServices } from '../../src/bootstrap/application/httpOwnership';
import { startServices } from '../helpers/startServices';

const services = [...httpOwnershipServices, valueService(LOGGER_TOKEN, appLogger)];

test('stopping runs every HTTP cleanup once, newest first, before the throttle store closes', async () => {
	const { application, container } = await startServices(services);

	const register = container.resolve(CORE_HTTP_CLEANUP_TOKEN);

	const store = createMemoryThrottleStore();

	container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN).resolve(() => store);

	const ran: string[] = [];

	register(() => {
		ran.push(`first:${store.stats().disposed}`);
	});
	register(async () => {
		await Promise.resolve();
		ran.push(`second:${store.stats().disposed}`);
	});

	const stopped = await application.stop();

	expect(ran).toEqual(['second:false', 'first:false']);
	expect(stopped.successful).toBe(true);
	expect(store.stats().disposed).toBe(true);
	await application.stop();
	expect(ran).toHaveLength(2);
});

test('the logger is open while the HTTP cleanups run, though it is declared after them', async () => {
	const events: string[] = [];

	const { application, container } = await startServices([
		...httpOwnershipServices,
		resourceService(LOGGER_TOKEN, {
			create: () => ({
				name: 'fixture.logger',
				open: () => ({ ok: true, value: appLogger }),
				close: () => void events.push('logger closed'),
			}),
		}),
	]);

	container.resolve(CORE_HTTP_CLEANUP_TOKEN)(() => void events.push('http cleanup'));
	await application.stop();
	expect(events).toEqual(['http cleanup', 'logger closed']);
});

test('a failing HTTP cleanup is reported and the others still run', async () => {
	const { application, container } = await startServices(services);

	const register = container.resolve(CORE_HTTP_CLEANUP_TOKEN);

	const ran: string[] = [];

	register(() => void ran.push('first'));
	register(() => {
		throw new Error('second cleanup failed');
	});

	expect((await application.stop()).successful).toBe(false);
	expect(ran).toEqual(['first']);
});

test('each application owns its own cleanups and refuses one after it stopped', async () => {
	const first = await startServices(services);

	const second = await startServices(services);

	const ran: string[] = [];

	first.container.resolve(CORE_HTTP_CLEANUP_TOKEN)(() => void ran.push('first'));
	second.container.resolve(CORE_HTTP_CLEANUP_TOKEN)(() => void ran.push('second'));
	const register = first.container.resolve(CORE_HTTP_CLEANUP_TOKEN);

	try {
		await first.application.stop();
		expect(ran).toEqual(['first']);
		expect(() => register(() => {})).toThrow('disposed');
	} finally {
		await second.application.stop();
	}

	expect(ran).toEqual(['first', 'second']);
});
