import { describe, expect, test } from 'bun:test';

import * as httpHelpers from '../../src/testing/httpHelpers';
import * as testing from '../../src/testing/index';

describe('src/testing barrel', () => {
	test('re-exports only HTTP helpers by identity', () => {
		expect('createTestApp' in testing).toBe(false);
		expect(testing.actingAs).toBe(httpHelpers.actingAs);
		expect(testing.actingAsHeaders).toBe(httpHelpers.actingAsHeaders);
		expect(testing.mergeHeaders).toBe(httpHelpers.mergeHeaders);
		expect(testing.postForm).toBe(httpHelpers.postForm);
		expect(testing.postJson).toBe(httpHelpers.postJson);
		expect(testing.resetActingAs).toBe(httpHelpers.resetActingAs);
	});
});
