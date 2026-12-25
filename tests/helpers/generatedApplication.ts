import { join } from 'node:path';

/** The composed application of a generated app's src/app.ts, from the framework it imports. */
export async function generatedApplication(root: string) {
	const { default: definition } = await import(join(root, 'src/app.ts'));

	const bootstrap: typeof import('../../src/bootstrap/application') = await import(
		Bun.resolveSync('@getstrata/bootstrap/application', root)
	);

	return bootstrap.buildApplication(definition, { root });
}
