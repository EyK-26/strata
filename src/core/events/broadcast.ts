import type { Server, WebSocketHandler } from 'bun';

import { refusalResponse } from '../http/response';

type Channel = Readonly<{ tenant: string; channel: string }>;

type Subscription = { topic: string; revoked: AbortSignal; dispose?: () => void };

function topic(address: Channel) {
	const { tenant, channel } = address;

	if (
		typeof tenant !== 'string' ||
		!tenant.trim() ||
		tenant.length > 128 ||
		typeof channel !== 'string' ||
		!channel.trim() ||
		channel.length > 128
	) {
		throw new TypeError('Expected a bounded tenant and channel.');
	}

	return JSON.stringify(['strata.broadcast', tenant, channel]);
}

/** A read-only native topic. The application authenticates, selects the tenant and owns revocation. */
export function privateBroadcast<Event>(options: {
	origin: string;
	authorize: (request: Request) => Promise<(Channel & { revoked: AbortSignal }) | null>;
}) {
	const { origin, authorize } = options;

	if (!/^https?:\/\//.test(origin) || new URL(origin).origin !== origin) {
		throw new TypeError('Expected a canonical HTTP origin.');
	}

	const websocket: WebSocketHandler<Subscription> = {
		maxPayloadLength: 1024,
		closeOnBackpressureLimit: true,
		open(socket) {
			const { topic: key, revoked } = socket.data;

			const close = () => {
				socket.unsubscribe(key);
				socket.close(1008, 'Subscription ended');
			};

			if (revoked.aborted) {
				return close();
			}

			revoked.addEventListener('abort', close, { once: true });
			socket.data.dispose = () => revoked.removeEventListener('abort', close);
			socket.subscribe(key);
		},
		message(socket) {
			socket.close(1008, 'Read only');
		},
		close(socket) {
			socket.data.dispose?.();
		},
	};

	return {
		websocket,
		async upgrade(request: Request, server: Pick<Server<Subscription>, 'upgrade'>) {
			if (request.method !== 'GET' || request.headers.get('origin') !== origin) {
				return refusalResponse(403, 'Forbidden', undefined, request);
			}

			const grant = await authorize(request);

			if (!grant || grant.revoked.aborted) {
				return refusalResponse(403, 'Forbidden', undefined, request);
			}

			if (!server.upgrade(request, { data: { topic: topic(grant), revoked: grant.revoked } })) {
				return refusalResponse(400, 'Bad Request', undefined, request);
			}

			return undefined;
		},
		publish(server: Pick<Server<Subscription>, 'publish'>, address: Channel, event: Event) {
			const payload = JSON.stringify(event);

			if (!payload || Buffer.byteLength(payload) > 65536) {
				throw new RangeError('Expected at most 64 KiB of JSON.');
			}

			return server.publish(topic(address), payload);
		},
	};
}

export type BroadcastSocketData = Subscription;
