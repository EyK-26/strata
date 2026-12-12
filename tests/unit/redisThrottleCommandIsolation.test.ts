import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('one Redis command failure never closes another admitted request on the shared connection', async () => {
	const target = join(import.meta.dir, '../../src/core/http/throttleMiddleware.ts');

	const program = `
import assert from 'node:assert/strict';
import {mock} from 'bun:test';
const clients=[];
class SyntheticRedis {
  pending=new Map(); closed=0;
  constructor(){clients.push(this);}
  send(_command,args){
    const key=args[2];
    if(key==='reject')return Promise.reject(new Error('synthetic per-command failure'));
    if(key==='malformed')return Promise.resolve('not-a-counter');
    if(key==='throw')throw new Error('synthetic synchronous command failure');
    return new Promise((resolve,reject)=>this.pending.set(key,{resolve,reject}));
  }
  close(){
    this.closed++;
    for(const entry of this.pending.values())entry.reject(new Error('connection closed'));
    this.pending.clear();
  }
}
const nativeBun=await import('bun');
mock.module('bun',()=>({...nativeBun,RedisClient:SyntheticRedis}));
const {createRedisThrottleConsumer}=await import(${JSON.stringify(target)});
for(const mode of ['reject','malformed','timeout','throw']){
  clients.length=0;
  const consume=createRedisThrottleConsumer({
    redisUrl:'synthetic://fixture',
    commandTimeoutMs:200,
  });
  const failure=consume(mode,60).then(()=>null,error=>error);
  if(mode==='timeout')await Bun.sleep(25);
  const healthy=consume('healthy',60).then(value=>({value}),error=>({error}));
  // Both logical requests have been admitted before any synthetic command settles.
  await Promise.resolve();
  const first=clients[0]; assert.ok(first); assert.equal(clients.length,1);
  assert.ok(await failure instanceof Error);
  assert.equal(first.closed,0,'A command failure must leave another admitted request alive');
  const next=consume('next',60);
  await Promise.resolve();
  const replacement=clients[1]; assert.ok(replacement);
  replacement.pending.get('next').resolve(1);
  assert.equal(await next,1);
  first.pending.get('healthy').resolve(1);
  assert.deepEqual(await healthy,{value:1});
  assert.equal(first.closed,1,'Retired connection closes only after its admitted requests settle');
  consume.dispose(); consume.dispose();
  assert.equal(replacement.closed,1);
}
`;

	const child = Bun.spawn([
		process.execPath,
		'--no-env-file',
		`--tsconfig-override=${join(import.meta.dir, '../../tsconfig.json')}`,
		'-e',
		program,
	], {
		cwd: join(import.meta.dir, '../..'),
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10000,
		killSignal: 'SIGKILL',
	});

	const [exit, output, errors] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	expect({ exit, output, errors }).toEqual({ exit: 0, output: '', errors: '' });
}, 12000);
