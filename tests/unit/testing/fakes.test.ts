import { describe, expect, test } from 'bun:test';

import { Notification } from '#core/notifications/index';

import {
	eventFake,
	httpFake,
	mailFake,
	notificationFake,
	queueFake,
	storageFake,
} from '../../../src/bootstrap/testing/fakes';
import { isWorkspaceAdmin } from '../../../src/core/auth/membershipContext';
import { Job } from '../../../src/core/queue';
import { safeFetch } from '../../../src/core/security/safeFetch';

class Send extends Job<{ id: number }> {
	static override readonly jobName = 'fakes.send';

	async handle(): Promise<void> {}
}

class Other extends Job<Record<string, never>> {
	static override readonly jobName = 'fakes.other';

	async handle(): Promise<void> {}
}

describe('fakes', () => {
	test('mail failures show what was sent', async () => {
		const mail = mailFake();

		mail.api.assertNothingSent();
		expect(() => mail.api.assertSent(() => true)).toThrow('no mail was sent');

		for (let index = 0; index < 6; index++) {
			await mail.driver.send({ to: 'a@example.test', subject: 'S', body: 'B', html: '<p/>' });
		}

		mail.api.assertNotSent((message) => message.to === 'b@example.test');
		expect(mail.api.sent()).toHaveLength(6);
		expect(() => mail.api.assertSent(() => false)).toThrow('and 1 more');
		expect(() => mail.api.assertNothingSent()).toThrow('a@example.test');
		mail.clear();
		mail.api.assertNothingSent();
	});

	test('notifications are recorded and matched', () => {
		const fake = notificationFake();

		fake.api.assertNothingSent();
		expect(() => fake.api.assertSent(() => true)).toThrow('none was sent');

		class Ping extends Notification {
			override via(): string[] {
				return [];
			}
		}

		fake.record({ id: 1, email: 'a@example.test' }, new Ping());
		fake.api.assertSent((entry) => entry.notification instanceof Ping);
		fake.api.assertNotSent(() => false);
		fake.api.assertSentTimes(() => true, 1);
		expect(fake.api.sent()).toHaveLength(1);
		expect(() => fake.api.assertSent(() => false)).toThrow('A notification was sent');
		expect(() => fake.api.assertNothingSent()).toThrow('some were sent');
		fake.clear();
		fake.api.assertNothingSent();
	});

	test('a queue records jobs, runs them unless faked, and matches payloads', async () => {
		const ran: unknown[] = [];

		const fake = queueFake();

		const queue = fake.wrap({ dispatch: async (_job, payload) => void ran.push(payload) });

		fake.api.assertNothingPushed();
		expect(() => fake.api.assertPushed(Send)).toThrow('Expected job "Send" to be pushed');
		await queue.dispatch(new Send(), { id: 1 });
		fake.api.assertPushed(Send, (payload: { id: number }) => payload.id === 1);
		expect(() => fake.api.assertPushed(Send, { id: 2 })).toThrow('no payload matched');
		fake.api.assertNotPushed(Other);
		fake.api.assertPushedTimes(Send, 1);
		expect(() => fake.api.assertNothingPushed()).toThrow();
		fake.api.fake();
		await queue.dispatch(new Send(), { id: 2 });
		expect(ran).toEqual([{ id: 1 }]);
		fake.clear();
		fake.api.assertNothingPushed();
	});

	test('events run their listeners unless faked', async () => {
		const fake = eventFake();

		const bus = fake.bus();

		const heard: unknown[] = [];

		bus.listen('thing', (payload) => void heard.push(payload));
		expect(() => fake.api.assertDispatched('thing')).toThrow('Expected event "thing"');
		await bus.dispatch('thing', 1);
		fake.api.assertDispatched('thing', 1);
		expect(() => fake.api.assertDispatched('thing', 2)).toThrow('no payload matched');
		fake.api.assertNotDispatched('other');
		fake.api.assertDispatchedTimes('thing', 1);
		expect(() => fake.api.assertNothingDispatched()).toThrow();
		fake.api.fake();
		await bus.dispatch('thing', 2);
		expect(heard).toEqual([1]);
		fake.clear();
		fake.api.assertNothingDispatched();
	});

	test('files are kept in memory', async () => {
		const { driver, files, clear } = storageFake();

		await driver.put('a', 'hello');
		await driver.writeStream('b', new Blob(['world']).stream());
		expect(await driver.exists('a')).toBe(true);
		expect(new TextDecoder().decode((await driver.get('a')) ?? undefined)).toBe('hello');
		expect(await new Response(await driver.readStream('b')).text()).toBe('world');
		await driver.delete('a');
		expect(await driver.get('a')).toBeNull();
		expect(await driver.readStream('a')).toBeNull();
		expect([...files.keys()]).toEqual(['b']);
		clear();
		expect(files.size).toBe(0);
	});

	test('outbound requests need a fake, and a swallowed one still fails the test', async () => {
		const fake = httpFake();

		const server = Bun.serve({ port: 0, fetch: () => new Response('local') });

		fake.install();

		try {
			fake.api.fake('https://api.invalid/a', new Response('A'));
			fake.api.fake('https://api.invalid/b*', (request) => new Response(request.method));
			fake.api.fake('https://api.invalid/c', { status: 201, body: 'C' });
			fake.api.fake('https://api.invalid/d', { json: { d: 1 } });
			expect(await (await fetch('https://api.invalid/a')).text()).toBe('A');
			expect(await (await fetch(new Request('https://api.invalid/b?x=1'))).text()).toBe('GET');
			expect((await fetch(new URL('https://api.invalid/c'))).status).toBe(201);
			expect(await (await safeFetch('https://api.invalid/d')).json()).toEqual({ d: 1 });
			expect(await (await fetch(server.url)).text()).toBe('local');
			fake.api.assertSent('https://api.invalid/a');
			expect(fake.api.sent()).toHaveLength(4);
			expect(() => fake.api.assertNothingSent()).toThrow('https://api.invalid/a');
			fake.verify();
			const stray = fetch('https://other.invalid/x', { method: 'POST' });

			await expect(stray).rejects.toThrow(
				'Unexpected outbound request POST https://other.invalid/x. Fake it: app.http.fake("https://other.invalid/x"',
			);
			expect(() => fake.verify()).toThrow('app.http.fake(');
			fake.clear();
			expect(() => fake.api.assertSent('https://api.invalid/a')).toThrow('Sent: none');
			fake.api.assertNothingSent();
		} finally {
			fake.restore();
			await server.stop(true);
		}
	});

	test('nobody administers a workspace outside one', () => {
		expect(isWorkspaceAdmin(null)).toBe(false);
	});
});
