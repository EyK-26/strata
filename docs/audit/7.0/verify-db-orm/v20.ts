import { Model, ModelQuery } from '/home/user/strata/src/core/database/model.ts';
const want = { ModelQuery: ['chunk', 'chunkById', 'lazy', 'exists', 'sum', 'avg', 'max', 'update', 'delete', 'increment', 'firstOrFail', 'latest', 'oldest', 'distinct', 'whereBetween', 'whereLike', 'whereColumn', 'whereIn', 'insert', 'upsert'],
	Model: ['increment', 'refresh', 'fresh', 'isDirty', 'wasChanged', 'getChanges', 'touch', 'replicate', 'loadMissing', 'loadCount', 'load'] };
const has = (proto: object, n: string) => { for (let p: any = proto; p; p = Object.getPrototypeOf(p)) if (Object.getOwnPropertyNames(p).includes(n)) return true; return false; };
for (const [name, cls] of [['ModelQuery', ModelQuery], ['Model', Model]] as const) {
	const list = (want as any)[name] as string[];
	console.log(name, 'missing:', list.filter((n) => !has(cls.prototype, n)).join(', '), '| present:', list.filter((n) => has(cls.prototype, n)).join(', '));
}
console.log('ModelQuery methods:', Object.getOwnPropertyNames(ModelQuery.prototype).filter((n) => !n.startsWith('#') && n !== 'constructor').sort().join(' '));
