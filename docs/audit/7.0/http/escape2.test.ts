import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { createHttpKernel } from '/home/user/strata/src/bootstrap/httpKernel';

test('escape via kernel.composed with a non-Response result', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const kernel = createHttpKernel(deps);
  for (const [label, route] of [
    ['composed json', kernel.composed((async () => undefined) as never, 'json')],
    ['public document', kernel.wrapPublicDocument((async () => undefined) as never)],
  ] as const) {
    try {
      const r = await (route as (r: Request) => Promise<Response>)(new Request('http://x/a'));
      console.log(`${label}: handled -> ${r.status}`);
    } catch (error) {
      console.log(`${label}: escaped the kernel -> ${(error as Error).name}: ${(error as Error).message}`);
    }
  }
});
