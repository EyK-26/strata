import { DEFAULT_QUEUE_VISIBILITY_MS } from '#core/queue/queueConfig';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
/** Single-key steps of the Streams worker, for tests that hold a reservation themselves. */
import {
	pollStreamPriorities,
	type StreamReservation,
	streamRetryKey,
} from '#core/queue/redisStreamsProtocol';

type Client = Parameters<typeof pollStreamPriorities>[0];

/** The worker's poll, over one priority. */
export async function reserveStreamJob(
	client: Client,
	key: string,
	owner: string,
	cursor = '0-0',
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<{ reservation: StreamReservation | null; cursor: string }> {
	const { cursors, hit } = await pollStreamPriorities(client, [key], owner, [cursor], visibilityMs);

	const reservation = hit && {
		id: hit.reservation.id,
		owner: hit.reservation.owner,
		payload: hit.reservation.payload,
	};

	return { reservation, cursor: cursors[0] ?? cursor };
}

/** Put due retries on the stream without reserving them, so that a worker still can. */
export async function promoteStreamRetries(client: Client, key: string): Promise<number> {
	return Number(
		await client.send('EVAL', [
			`local now = redis.call('TIME')
local due = tonumber(now[1])*1000 + math.floor(tonumber(now[2])/1000)
local entries = redis.call('ZRANGE', KEYS[2], '-inf', due, 'BYSCORE')
for _, payload in ipairs(entries) do
  redis.call('XADD', KEYS[1], '*', 'payload', payload)
  redis.call('ZREM', KEYS[2], payload)
end
return #entries`,
			'2',
			streamQueueKey(key),
			streamRetryKey(key),
		]),
	);
}
