#!/usr/bin/env bun
/** Every overlapping public value must retain identity across entrypoints. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { tokenOwners } from './build-core';

const directory = join(import.meta.dir, '../packages/strata-core');

const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));

const root = await import(join(directory, 'dist/index.js'));

const split: string[] = [];

let checked = 0;

for (const [name, entry] of Object.entries(manifest.exports)) {
	if (name === '.' || !entry || typeof entry !== 'object') {
		continue;
	}

	const target = Reflect.get(entry, 'import');

	assert.equal(typeof target, 'string');
	const specifier = `@getstrata/core/${name.slice(2)}`;

	const module = await import(
		tokenOwners.has(specifier) ? specifier : join(directory, String(target))
	);

	for (const [key, value] of Object.entries(module)) {
		if (key === 'default' || !(key in root)) {
			continue;
		}

		if (!Object.is(value, root[key])) {
			split.push(`${name} splits the identity of ${key}`);
		}

		checked++;
	}
}

assert.deepEqual(split, [], 'All overlapping exports must be identical');
console.log(`Public subpath value identities OK (${checked} shared names).`);
