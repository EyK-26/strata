/** A test file that wants everything as after a boot, and leaves everything it can behind. */
import { expect, test } from 'bun:test';

import { useApplication, type UseApplicationOptions } from '#bootstrap/testing';
import { CACHE_TOKEN } from '#core/contracts/serviceTokens';

import { handled, Remember } from './src/app';

const redis = process.env.REDIS_DRIVERS === '1';

export function visit(name: string, options: UseApplicationOptions = {}) {
	const app = useApplication({ redis, ...options });

	test(name, async () => {
		console.log(`visit ${name}`);

		const cache = app.app.context.container.resolve(CACHE_TOKEN);

		const { queue } = app.app;

		await app.assertDatabaseCount('things', 0);
		expect(await cache.get('kept')).toBeUndefined();
		app.queue.assertNothingPushed();
		app.mail.assertNothingSent();
		app.storage.assertNothingStored();
		expect(app.http.sent()).toEqual([]);
		expect(new Date().getFullYear()).toBeLessThan(2040);

		(await app.get('/api/v1/few')).assertOk();
		(await app.get('/api/v1/few')).assertStatus(429);
		expect((await app.get('/metrics')).text).toContain(
			'http_requests_total{method="GET",path="/api/v1/few",status="200"} 1\n',
		);

		handled.splice(0);
		await queue.dispatch(new Remember(), { what: name });
		// With Redis it waits for a worker, which finds nothing of another file.
		expect(handled).toEqual(redis ? [] : [name]);

		await app.run((db) =>
			db.execute({ text: `INSERT INTO things (name) VALUES ('left')`, params: [] }),
		);
		await cache.put('kept', 1, 60);
		app.queue.fake();
		app.events.fake();
		app.http.fake('https://kept.example/*', { json: {} });
		await fetch('https://kept.example/');
		app.travelTo(new Date('2040-01-01T00:00:00Z'));
	});

	return app;
}
