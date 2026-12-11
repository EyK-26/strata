// Measure in-process: where per-request time goes in the composed stack.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { createHttpKernel } from '/home/user/strata/src/bootstrap/httpKernel';
import { withMiddleware } from '/home/user/strata/src/core/http/routeMiddleware';

async function time(label: string, n: number, fn: () => Promise<Response>) {
  for (let i = 0; i < 500; i++) await (await fn()).arrayBuffer();
  const t = performance.now();
  for (let i = 0; i < n; i++) await (await fn()).arrayBuffer();
  const us = ((performance.now() - t) * 1000) / n;
  return `${label}: ${us.toFixed(0)}us/request`;
}

test('overhead split', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const kernel = createHttpKernel(deps);
  const handler = async () => Response.json({ ok: true });
  const responseOnly = withMiddleware(...kernel.globalMiddleware('json'))(handler);
  const full = kernel.composed(withMiddleware(...kernel.group('api'))(handler), 'json');
  const originalWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as { write: unknown }).write = () => true;
  const lines: string[] = [];
  try {
    lines.push(await time('bare handler', 5000, () => handler()));
    lines.push(await time('global response middleware (cors, headers, body limit, metrics, logging, request id, errors)', 5000, () => responseOnly(new Request('http://x/a'))));
    lines.push(await time('full kernel route (+ 2 persistence invocations, throttle, csrf)', 5000, () => full(new Request('http://x/a'))));
  } finally {
    (process.stdout as { write: unknown }).write = originalWrite;
  }
  console.log(lines.join('\n'));
}, 120_000);

test('one persistence invocation', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const run = () => deps.invoke({ kind: 'request', actor: { kind: 'system', policy: 'audit.probe' } }, async () => 1);
  for (let i = 0; i < 500; i++) await run();
  const n = 5000;
  const t = performance.now();
  for (let i = 0; i < n; i++) await run();
  console.log(`one empty persistence invocation: ${(((performance.now() - t) * 1000) / n).toFixed(0)}us`);
});
