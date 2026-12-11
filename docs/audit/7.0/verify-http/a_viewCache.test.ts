// Measure: EtaViewEngine reads, checks and compiles every template on every render (Eta cache is off).
import { test } from 'bun:test';
import { EtaViewEngine } from '/home/user/strata/src/core/view/etaViewEngine';
import { Eta } from '/home/user/strata/node_modules/eta';

test('view cache', async () => {
  const dir = '/tmp/claude-0/s/584444167283/scratchpad/audit/verify-http/views';
  const engine = new EtaViewEngine(dir);
  const data = { title: 'Tasks', tasks: Array.from({ length: 20 }, (_, i) => ({ id: i, name: `Task ${i}` })) };
  let reads = 0;
  await engine.render('tasks/index', data);
  const eta = (engine as unknown as { eta: { readFile: (p: string) => string } }).eta;
  const original = eta.readFile;
  eta.readFile = (p: string) => { reads++; return original(p); };
  const n = 2000;
  let t = performance.now();
  for (let i = 0; i < n; i++) await engine.render('tasks/index', data);
  const framework = ((performance.now() - t) * 1000) / n;
  const cached = new Eta({ views: dir, autoTrim: false, cache: true });
  await cached.renderAsync('tasks/index.eta', data);
  t = performance.now();
  for (let i = 0; i < n; i++) {
    const body = await cached.renderAsync('tasks/index.eta', data);
    await cached.renderAsync('layouts/app.eta', { ...data, body });
  }
  const withCache = ((performance.now() - t) * 1000) / n;
  console.log(`EtaViewEngine: ${framework.toFixed(0)}us/render, template file reads during ${n} renders: ${reads}; same templates with Eta cache:true: ${withCache.toFixed(0)}us/render`);
});
