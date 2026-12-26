import { describe, expect, test } from 'bun:test';

describe('Bun 1.4 test scripts', () => {
	test('package.json exposes the parallel unit run', async () => {
		const pkg = await Bun.file(new URL('../../package.json', import.meta.url)).json();

		expect(pkg.scripts['unit:parallel']).toContain(
			'bun test --isolate=modules --parallel tests/unit',
		);
		expect(pkg.scripts['test:parallel']).toBeUndefined();
	});
});
