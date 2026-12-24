/**
 * The security regression net for the framework's account routes: every route of representative
 * generated applications, with its labels, declared options and OpenAPI operation. A difference
 * here is a change in who may call what. Regenerate with UPDATE_ROUTE_INVENTORY=1 and review it.
 */
import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import profiles from '../../fixtures/security/route-inventory-profiles.json';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory';

const fixtures = resolve(import.meta.dir, '../../fixtures/security');

/** One route per line keeps a review of a difference readable. */
function render(routes: Record<string, unknown>): string {
	const lines = Object.keys(routes)
		.sort()
		.map((key) => `\t${JSON.stringify(key)}: ${JSON.stringify(routes[key])}`);

	return `{\n${lines.join(',\n')}\n}\n`;
}

for (const { name, args } of profiles) {
	test(`route security inventory: ${name}`, async () => {
		const path = join(fixtures, `route-inventory-${name}.txt`);

		const actual = render(await generatedRouteInventory(args));

		if (process.env.UPDATE_ROUTE_INVENTORY === '1') {
			await writeFile(path, actual);
		}

		const expected = await readFile(path, 'utf8');

		expect(actual.split('\n')).toEqual(expected.split('\n'));
	}, 60_000);
}
