import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { MINIMUM_REDIS_VERSION } from '../../src/bootstrap/redisServerVersion';

const root = join(import.meta.dir, '../..');

/** The Redis release that introduced each command Strata sends (redis.io command pages). */
const introducedIn: Readonly<Record<string, readonly [number, number]>> = {
	DECR: [1, 0],
	DEL: [1, 0],
	EVAL: [2, 6],
	EVAL_RO: [7, 0],
	EVALSHA: [2, 6],
	EVALSHA_RO: [7, 0],
	EXISTS: [1, 0],
	GET: [1, 0],
	HELLO: [6, 0],
	HEXISTS: [2, 0],
	HGET: [2, 0],
	HINCRBY: [2, 0],
	HMGET: [2, 0],
	HSET: [2, 0],
	INCR: [1, 0],
	PEXPIRE: [2, 6],
	PEXPIRETIME: [7, 0],
	PTTL: [2, 6],
	SCAN: [2, 8],
	SET: [1, 0],
	TIME: [2, 6],
	TYPE: [1, 0],
	XACK: [5, 0],
	XADD: [5, 0],
	XAUTOCLAIM: [6, 2],
	XCLAIM: [5, 0],
	XDEL: [5, 0],
	XGROUP: [5, 0],
	XLEN: [5, 0],
	XPENDING: [5, 0],
	XRANGE: [5, 0],
	XREADGROUP: [5, 0],
	XREVRANGE: [5, 0],
	ZADD: [1, 2],
	ZCARD: [1, 2],
	ZCOUNT: [2, 0],
	ZRANGE: [1, 2],
	ZREM: [1, 2],
	ZSCORE: [1, 2],
};

async function sources(): Promise<Map<string, string>> {
	const files = new Map<string, string>();

	for await (const path of new Bun.Glob('src/**/*.ts').scan({ cwd: root })) {
		files.set(path, await readFile(join(root, path), 'utf8'));
	}

	return files;
}

test('every Lua script and client command exists in the documented minimum Redis', async () => {
	const used = new Map<string, Set<string>>();

	const dynamic: string[] = [];

	for (const [path, source] of await sources()) {
		// Lua inside script strings: a computed command name would escape this check.
		for (const call of source.matchAll(/redis\.p?call\(\s*([^,)]*)/g)) {
			const literal = /^'([A-Za-z_]+)'$/.exec(String(call[1]).trim());

			if (!literal) {
				dynamic.push(`${path}: ${call[0]}`);
				continue;
			}

			const command = String(literal[1]).toUpperCase();

			used.set(command, (used.get(command) ?? new Set()).add(path));
		}

		// Commands the TypeScript clients send directly, including a chosen script command.
		for (const call of source.matchAll(
			/\.(?:send|command)\(\s*(?:[^,()?]*\?\s*)?'([A-Z_]+)'(?:\s*:\s*'([A-Z_]+)')?/g,
		)) {
			for (const command of [call[1], call[2]].filter((name) => name !== undefined)) {
				used.set(String(command), (used.get(String(command)) ?? new Set()).add(path));
			}
		}
	}

	expect(dynamic).toEqual([]);
	// The scan must keep finding the scripts it guards.
	expect(used.get('XAUTOCLAIM')?.size).toBeGreaterThan(0);
	expect(used.get('EVALSHA_RO')?.size).toBeGreaterThan(0);
	expect(used.get('HINCRBY')?.has('src/core/http/redisThrottleStore.ts')).toBe(true);

	const unknown = [...used.keys()].filter((command) => !(command in introducedIn));

	expect(unknown, 'add each new command with the release that introduced it').toEqual([]);

	const { major, minor } = MINIMUM_REDIS_VERSION;

	const newer = [...used]
		.filter(([command]) => {
			const [since, sinceMinor] = introducedIn[command] ?? [0, 0];

			return since > major || (since === major && sinceMinor > minor);
		})
		.map(([command, paths]) => `${command}: ${[...paths].join(', ')}`);

	expect(newer).toEqual([]);
});

test('the documented minimum is the enforced minimum', async () => {
	const { major, minor } = MINIMUM_REDIS_VERSION;

	const guide = await readFile(join(root, 'docs/deployment.md'), 'utf8');

	expect(guide).toContain(`Redis ${major}.${minor} or newer`);
});
