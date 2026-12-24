import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Example business rule for this fixture only; tokens still need their scoped grants. `list` allows
 * `viewAny` alone, the policy's first method.
 */
export async function allowRolePolicy(
	app: string,
	name: string,
	role: 'admin' | 'member',
	allowed: 'all' | 'list' = 'all',
) {
	const path = join(app, 'src/modules', name.toLowerCase(), 'policies', `${name}Policy.ts`);

	const source = await readFile(path, 'utf8');

	assert.equal(source.match(/return false;/g)?.length, 5);
	const rule = `return _user?.role === "${role}";`;

	await writeFile(
		path,
		allowed === 'all'
			? source.replaceAll('return false;', rule)
			: source.replace('return false;', rule),
	);
}
