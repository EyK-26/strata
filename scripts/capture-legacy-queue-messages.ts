#!/usr/bin/env bun
/**
 * Record the exact Redis messages a released framework version stores for identity-bearing
 * jobs, so tests/integration/legacyQueueMessages.integration.test.ts can replay them through
 * the current workers. Run it against a checkout of the release, with Redis available:
 *
 *   git worktree add --detach /tmp/strata-v5.0.0 v5.0.0
 *   ln -s "$PWD/node_modules" /tmp/strata-v5.0.0/node_modules
 *   REDIS_URL=redis://localhost:6379 bun scripts/capture-legacy-queue-messages.ts /tmp/strata-v5.0.0 v5.0.0
 *
 * Add a fixture for every release that changes what a queued job stores.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { RedisClient } from 'bun';

import {
	LEGACY_QUEUE_AUDIENCE,
	LEGACY_QUEUE_IDENTITIES,
	LEGACY_QUEUE_JOB,
	LEGACY_QUEUE_KEY,
	LEGACY_QUEUE_PAYLOAD,
	type LegacyQueueFixture,
} from '../tests/fixtures/legacy-queue-messages/scenario.ts';

const [checkout, version] = process.argv.slice(2);

const redisUrl = process.env.REDIS_URL?.trim();

if (!checkout || !version?.match(/^v\d+\.\d+\.\d+$/) || !redisUrl) {
	console.error(
		'Usage: REDIS_URL=... bun scripts/capture-legacy-queue-messages.ts <checkout> <vX.Y.Z>',
	);
	process.exit(1);
}

const source = (path: string) => import(join(resolve(checkout), 'src/core/queue', path));

// Released versions share these APIs with the current source, so its types describe them.
const { Job }: typeof import('../src/core/queue/index.ts') = await source('index.ts');

const { JobRegistry }: typeof import('../src/core/queue/jobRegistry.ts') =
	await source('jobRegistry.ts');

const {
	createIdentityQueue,
	createQueueHandoff,
}: typeof import('../src/core/queue/queueHandoff.ts') = await source('queueHandoff.ts');

const { RedisQueue }: typeof import('../src/core/queue/redisQueue.ts') =
	await source('redisQueue.ts');

const { RedisStreamsQueue, streamQueueKey }: typeof import('../src/core/queue/redisStreams.ts') =
	await source('redisStreams.ts');

class LegacyReport extends Job {
	override async handle() {}
}

const handoff = createQueueHandoff({ key: LEGACY_QUEUE_KEY, audience: LEGACY_QUEUE_AUDIENCE });

const redis = new RedisClient(redisUrl);

const fixture: LegacyQueueFixture = { version, lists: {}, streams: {} };

try {
	for (const [label, identity] of Object.entries(LEGACY_QUEUE_IDENTITIES)) {
		// Separate keys: a release refuses to activate Streams over keys holding list state.
		const queueKeys = (): [string, string, string] => {
			const prefix = `strata:legacy-capture:${crypto.randomUUID()}`;

			return [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];
		};

		const keys = queueKeys();

		const streamKeys = queueKeys();

		const registry = new JobRegistry();

		registry.register(LEGACY_QUEUE_JOB, () => new LegacyReport());

		const job = registry.track(LEGACY_QUEUE_JOB, new LegacyReport());

		const lists = new RedisQueue(redisUrl, registry, keys);

		const streams = new RedisStreamsQueue(redisUrl, registry, streamKeys);

		try {
			await createIdentityQueue(lists, registry, handoff, identity).dispatch(
				job,
				LEGACY_QUEUE_PAYLOAD,
			);
			await createIdentityQueue(streams, registry, handoff, identity).dispatch(
				job,
				LEGACY_QUEUE_PAYLOAD,
			);

			const [stored] = await redis.send('LRANGE', [keys[1], '0', '-1']);

			const entries = await redis.send('XRANGE', [streamQueueKey(streamKeys[1]), '-', '+']);

			const fields: string[] = entries[0][1];

			fixture.lists[label] = stored;
			fixture.streams[label] = fields[fields.indexOf('payload') + 1] ?? '';
		} finally {
			lists.close();
			streams.close();
			await redis.send('DEL', [...keys, ...streamKeys, ...streamKeys.map(streamQueueKey)]);
		}
	}
} finally {
	redis.close();
}

const directory = join(import.meta.dir, '../tests/fixtures/legacy-queue-messages');

await mkdir(directory, { recursive: true });
await writeFile(join(directory, `${version}.json`), `${JSON.stringify(fixture, null, '\t')}\n`);
console.log(
	`Captured ${version}: ${Object.keys(fixture.lists).length} identities on lists and streams.`,
);
