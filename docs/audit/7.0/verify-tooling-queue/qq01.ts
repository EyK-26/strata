import { RedisClient } from 'bun';
import { createRedisQueueQuarantine } from '/home/user/strata/src/core/queue/queueQuarantine';
import { queueInvalidKey } from '/home/user/strata/src/core/queue/redisQueue';
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const prefix = `strata:audit:verify-tooling-queue:qq01:${crypto.randomUUID()}`;
const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];
const redis = new RedisClient(redisUrl);
const q = createRedisQueueQuarantine({ redisUrl, transport: 'lists', keys });
const key = queueInvalidKey(keys[1]);
// two identical pre-7.0 raw entries
await redis.send('LPUSH', [key, '{not json', '{not json']);
const listed = await q.list();
console.log('ids:', listed.map((m) => m.id), 'unique:', new Set(listed.map((m) => m.id)).size);
console.log('forget #1:', await q.forget(listed[0]!.id), 'left', await redis.llen(key));
console.log('forget #1 again:', await q.forget(listed[0]!.id), 'left', await redis.llen(key));
// paging miss: target at index 500 (page 2); a concurrent removal of an earlier entry shifts it to 499
await redis.send('DEL', [key]);
const filler = Array.from({ length: 500 }, (_, i) => `filler-${i}`);
await redis.send('RPUSH', [key, ...filler, 'target']);
const target = (await q.list(1000)).find((m) => m.payload === 'target')!;
// interpose: remove one filler after the first page is read
const origSend = redis.send.bind(redis);
let pages = 0;
const q2client = (q as any);
// emulate by patching Bun RedisClient prototype send for LRANGE
const proto = Object.getPrototypeOf(redis) as any;
const realSend = proto.send;
proto.send = async function (cmd: string, args: string[]) {
  const r = await realSend.call(this, cmd, args);
  if (cmd === 'LRANGE' && args[0] === key && args[1] === '0' && pages++ === 0) await realSend.call(redis, 'LREM', [key, '1', 'filler-0']);
  return r;
};
console.log('forget(target) with a concurrent removal:', await q.forget(target.id));
proto.send = realSend;
console.log('target still stored:', (await redis.send('LPOS', [key, 'target'])) !== null);
console.log('forget(target) rerun:', await q.forget(target.id));
await redis.send('DEL', [key]);
q.close(); redis.close();
