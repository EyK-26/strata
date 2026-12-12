#!/usr/bin/env bun
/** Keep SAML optional and UI dependencies in applications. */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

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

const indexJs = await readFile(join(ROOT, 'packages/strata-core/dist/index.js'), 'utf8');

if (/from\s+["']@node-saml\/node-saml["']/.test(indexJs)) {
	errors.push('dist/index.js has a static @node-saml/node-saml import; SAML must lazy-import');
}

const viewEntry = await readFile(join(ROOT, 'packages/strata-core/dist/entries/view.js'), 'utf8');

for (const source of [viewEntry, indexJs]) {
	if (/(?:from\s+|import\s*\()(["'])(?:eta|react|react-dom)(?:\/[^"']*)?\1/.test(source)) {
		errors.push('Application page rendering must stay outside the framework bundle.');
	}
}

if (errors.length > 0) {
	console.error(`Optional peer verification failed:\n${errors.map((e) => `- ${e}`).join('\n')}`);
	process.exit(1);
}

console.log('Optional peers verified.');
