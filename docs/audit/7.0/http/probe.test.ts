import { test, expect } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
test('probe', () => {
  const d = createMockDependencies(new ServiceContainer());
  expect(d.container).toBeDefined();
});
