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

	// Every action starts out as the administrators' alone.
	const generated = /return is(?:Global|Workspace)Admin\(user\);/g;

	assert.equal(source.match(generated)?.length, 5);
	const rule = `return user?.role === "${role}";`;

	let rewritten = 0;

	await writeFile(
		path,
		source
			.replace(/^import \{ is(?:Global|Workspace)Admin \}.*\n/m, '')
			.replace(generated, () => (allowed === 'all' || rewritten++ === 0 ? rule : 'return false;')),
	);
}
