import { expect, test } from 'bun:test';

import { assertCpuBudget, verifyMinimalResponse } from '../../scripts/bench-http';

test('minimal HTTP workload verifies the actual app pipeline alongside the transport baseline', () => {
	const headers = new Headers();

	const json = '{"ok":true}';

	verifyMinimalResponse(200, json, headers, true);
	expect(() => verifyMinimalResponse(200, json, headers)).toThrow('middleware');
	headers.set('x-bench', 'passed');
	expect(() => verifyMinimalResponse(200, json, headers)).toThrow('response policy');
	headers.set('x-content-type-options', 'nosniff');
	expect(() => verifyMinimalResponse(200, json, headers)).toThrow('request identity');
	headers.set('x-request-id', 'one');
	verifyMinimalResponse(200, json, headers);
	for (const bare of [false, true]) {
		expect(() => verifyMinimalResponse(200, '{}', headers, bare)).toThrow();
		expect(() => verifyMinimalResponse(401, json, headers, bare)).toThrow();
	}
});

test('server CPU guard rejects a supervisor PID, invalid samples and median regressions', () => {
	expect(assertCpuBudget([800, 350, 240], 350)).toBe(350);
	expect(() => assertCpuBudget([355, 240, 390], 350)).toThrow('exceeded');
	for (const samples of [[], [0, 1, 1], [1, Number.NaN, 1]]) {
		expect(() => assertCpuBudget(samples, 350)).toThrow('listening Bun');
	}
});
