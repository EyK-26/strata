import { describe, expect, test } from 'bun:test';

import { createTestApp } from '../../src/testing/createTestApp';
import * as httpHelpers from '../../src/testing/httpHelpers';
import * as testing from '../../src/testing/index';

describe('src/testing barrel', () => {
	test('re-exports the test app factory and HTTP helpers by identity', () => {
		expect(testing.createTestApp).toBe(createTestApp);
		expect(testing.actingAs).toBe(httpHelpers.actingAs);
		expect(testing.actingAsHeaders).toBe(httpHelpers.actingAsHeaders);
		expect(testing.mergeHeaders).toBe(httpHelpers.mergeHeaders);
		expect(testing.postForm).toBe(httpHelpers.postForm);
		expect(testing.postJson).toBe(httpHelpers.postJson);
		expect(testing.resetActingAs).toBe(httpHelpers.resetActingAs);
	});
});
