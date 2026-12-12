import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Configure the generated application's current role grants without changing its auth adapter. */
export async function configureGeneratedModuleAbilities(
	app: string,
	memberAbilities: readonly string[],
): Promise<void> {
	const path = join(app, 'src/bootstrap/createApp.ts');

	const source = await readFile(path, 'utf8');

	const auth = 'auth: { create: createStarterAuthServices, token: STARTER_AUTH_SERVICES }';

	assert.equal(source.split(auth).length, 2, 'Expected one generated auth configuration.');
	await writeFile(
		path,
		'import { ADMIN_ABILITIES, MEMBER_ABILITIES } from ' +
			'"@getstrata/core/auth/abilityCatalog";\n' +
			source.replace(
				auth,
				`auth: {
    create: createStarterAuthServices,
    token: STARTER_AUTH_SERVICES,
    roleAbilities: (role: string) => role === "member"
      ? [...MEMBER_ABILITIES, ...${JSON.stringify(memberAbilities)}]
      : role === "admin" ? [...ADMIN_ABILITIES] : [],
  }`,
			),
	);
}
