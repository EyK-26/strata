import { expect, test } from 'bun:test';

import { createWebServer } from '@getstrata/bootstrap/web/server';
import { type BroadcastSocketData, privateBroadcast } from '@getstrata/core/events/broadcast';

test('private native broadcasts bind an authorized tenant, reject client writes and revoke live access', async () => {
	const origin = 'https://app.example.org';

	const grant = new AbortController();

	const address = { tenant: 'a:b', channel: 'updates' };

	let admitted = 0;

	const authorize = async (request: Request) => {
		admitted++;

		return request.headers.has('x-member') ? { ...address, revoked: grant.signal } : null;
	};

	expect(() => privateBroadcast({ origin: origin + '/path', authorize })).toThrow();
	const hub = privateBroadcast<string>({ origin, authorize });

	const server = createWebServer<BroadcastSocketData>({
		port: 0,
		native: { hostname: '127.0.0.1', websocket: hub.websocket },
		handle: hub.upgrade,
	});

	const url = server.url.href.replace('http:', 'ws:');

	const headers = { origin, 'x-member': '1' };

	async function connect() {
		const socket = new WebSocket(url, { headers });

		await new Promise<void>((resolve, reject) => {
			socket.onopen = () => resolve();
			socket.onerror = reject;
		});

		return socket;
	}

	try {
		const refusal = async (sent?: Record<string, string>) => {
			const response = await fetch(server.url, { headers: sent });

			return [response.status, await response.json()];
		};

		expect(await refusal()).toMatchObject([403, { code: 'forbidden' }]);
		expect(admitted).toBe(0);
		expect(await refusal({ origin })).toMatchObject([403, { code: 'forbidden' }]);
		expect(await refusal(headers)).toMatchObject([400, { code: 'bad_request' }]);
		const socket = await connect();

		const message = new Promise<string>((resolve) => {
			socket.onmessage = (e) => resolve(String(e.data));
		});

		expect(() => hub.publish(server, { ...address, tenant: '' }, 'x')).toThrow();
		expect(() => hub.publish(server, address, 'a'.repeat(65536))).toThrow();
		expect(hub.publish(server, { tenant: 'a', channel: 'b:updates' }, 'unrelated')).toBe(0);
		hub.publish(server, address, 'mine');
		expect(await message).toBe('"mine"');
		const closed = new Promise<number>((resolve) => {
			socket.onclose = (e) => resolve(e.code);
		});

		socket.send('change-channel');
		expect(await closed).toBe(1008);
		const next = await connect();

		const revoked = new Promise<number>((resolve) => {
			next.onclose = (e) => resolve(e.code);
		});

		grant.abort();
		expect(await revoked).toBe(1008);
		expect((await fetch(server.url, { headers })).status).toBe(403);
	} finally {
		server.stop(true);
	}
});

test('revocation between authorization and native open never subscribes the socket', () => {
	const { websocket } = privateBroadcast({
		origin: 'https://app.example.org',
		authorize: async () => null,
	});

	const calls: string[] = [];

	const socket = {
		data: { topic: 'room', revoked: AbortSignal.abort() },
		subscribe() {
			calls.push('subscribe');
		},
		unsubscribe() {
			calls.push('unsubscribe');
		},
		close() {
			calls.push('close');
		},
	};

	websocket.open?.(socket as unknown as import('bun').ServerWebSocket<BroadcastSocketData>);
	expect(calls).toEqual(['unsubscribe', 'close']);
});
