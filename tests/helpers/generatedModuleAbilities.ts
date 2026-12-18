import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Replace a generated module's ability grants with grants to every member, in the module's own
 * declaration: the application's auth configuration and model registry stay untouched.
 */
export async function grantModuleAbilitiesToMembers(
	app: string,
	module: string,
	memberAbilities: readonly string[],
): Promise<void> {
	const path = join(app, 'src/modules', module, 'index.ts');

	const source = await readFile(path, 'utf8');

	const generated = /\n {2}abilities: \{\n {4}admin: \[\n(?: {6}"[\w:-]+",\n)+ {4}\],\n {2}\},\n/;

	assert.match(source, generated, 'Expected the generated administrator grants.');
	await writeFile(
		path,
		source.replace(generated, `\n  abilities: { member: ${JSON.stringify(memberAbilities)} },\n`),
	);
}

/** Example business rule for this fixture only. Route checks still enforce scoped grants. */
export async function allowRolePolicy(app: string, name: string, role: 'admin' | 'member') {
	const path = join(app, 'src/modules', name.toLowerCase(), 'policies', `${name}Policy.ts`);

	const source = await readFile(path, 'utf8');

	assert.equal(source.match(/return false;/g)?.length, 5);
	await writeFile(path, source.replaceAll('return false;', `return _user?.role === "${role}";`));
}
