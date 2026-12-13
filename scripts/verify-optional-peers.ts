#!/usr/bin/env bun
/** Keep SAML optional and UI dependencies in applications. */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readCoreBuildGraph } from './core-build-graph';

const ROOT = join(import.meta.dir, '..');

const errors: string[] = [];

const packageJson = JSON.parse(
	await readFile(join(ROOT, 'packages/strata-core/package.json'), 'utf8'),
) as {
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

const name = '@node-saml/node-saml';

if (packageJson.dependencies?.[name]) {
	errors.push(`@getstrata/core must not list ${name} in dependencies`);
}

if (!packageJson.peerDependencies?.[name]) {
	errors.push(`@getstrata/core is missing optional peer ${name}`);
}

if (!packageJson.peerDependenciesMeta?.[name]?.optional) {
	errors.push(`@getstrata/core peer ${name} must be optional`);
}

for (const file of await readCoreBuildGraph(join(ROOT, 'packages/strata-core/dist'))) {
	for (const dependency of file.imports) {
		if (dependency.path === name && dependency.kind !== 'dynamic-import') {
			errors.push(file.path + ' statically loads optional SAML peer');
		}

		if (/^(?:eta|react|react-dom)(?:\/|$)/.test(dependency.path)) {
			errors.push(file.path + ' imports application-owned page rendering');
		}
	}
}

if (errors.length > 0) {
	console.error(`Optional peer verification failed:\n${errors.map((e) => `- ${e}`).join('\n')}`);
	process.exit(1);
}

console.log('Optional peers verified.');
