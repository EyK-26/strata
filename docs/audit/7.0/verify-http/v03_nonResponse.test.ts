// Non-Response handler results: undefined escapes the boundary (HTTP-03); a plain object becomes an empty 200 (DX-23).
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { createHttpKernel } from '/home/user/strata/src/bootstrap/httpKernel';

test('non-response results', async () => {
  const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));
  for (const [label, value] of [['undefined', undefined], ['plain object', { ok: true }], ['null', null]] as const) {
    const route = kernel.composed((async () => value) as never, 'json');
    try {
      const r = await (route as (r: Request) => Promise<Response>)(new Request('http://x/a'));
      console.log(`${label}: status ${r.status} body=${JSON.stringify(await r.text())}`);
    } catch (e) { console.log(`${label}: escaped -> ${(e as Error).message}`); }
  }
});
