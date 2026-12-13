#!/usr/bin/env bun
/** Stable public entries and private entries share one splitting graph. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ServiceToken } from '@getstrata/core/contracts/token';

import { tokenOwners } from './build-core';
import { readCoreBuildGraph } from './core-build-graph';
import { CORE_STANDALONE_SUBPATHS } from './core-shared-subpaths';

const root = join(import.meta.dir, '..');

const core = JSON.parse(await readFile(join(root, 'packages/strata-core/package.json'), 'utf8'));

const canonical = new Set<string>(CORE_STANDALONE_SUBPATHS);

const graph = await readCoreBuildGraph(join(root, 'packages/strata-core/dist'));

assert.equal(core.scripts['build:bundle'], 'bun ../../scripts/build-core.ts');
assert(!('build:subpaths' in core.scripts), 'Core must build all subpaths together');
assert(
	graph.some((file) => file.path.startsWith('chunks/')),
	'Expected shared split chunks',
);

for (const subpath of canonical) {
	assert.equal(core.exports[`./${subpath}`].import, `./dist/entries/${subpath}.js`);
}

for (const [name, entry] of Object.entries(core.exports)) {
	assert(entry && typeof entry === 'object');
	const target = Reflect.get(entry, 'import');

	assert.equal(typeof target, 'string', `Missing runtime target: ${name}`);
	assert(
		graph.some((file) => `./dist/${file.path}` === target),
		`Missing public entry: ${name}`,
	);
}

for (const file of graph) {
	for (const dependency of file.imports) {
		if (tokenOwners.has(dependency.path)) {
			const key = dependency.path.replace('@getstrata/core/', './');

			assert(core.exports[key]?.import, `Missing canonical token entry ${key}`);
			continue;
		}

		assert(
			!dependency.path.startsWith('@getstrata/core') && !dependency.path.startsWith('#strata-'),
			`Unresolved framework identity edge in ${file.path}: ${dependency.path}`,
		);
	}
}

// Every public token must use the canonical opaque brand, including tokens defined in the root bundle.
const dist = join(root, 'packages/strata-core/dist');

const rootExports = await import(join(dist, 'index.js'));

const canonicalTokens = await import('@getstrata/core/contracts/token');

const canonicalServices = await import(join(dist, 'entries/contracts/services.js'));

for (const [name, value] of Object.entries(rootExports)) {
	if (!name.endsWith('_TOKEN')) {
		continue;
	}

	assert(
		canonicalTokens.isServiceToken(value),
		`Public ${name} has a private or invalid token brand`,
	);
	assert.doesNotThrow(
		() => canonicalServices.valueService(value as ServiceToken<unknown>, undefined),
		`Public ${name} must be accepted by canonical valueService`,
	);
}

// The policy adapter is consumed by installed bootstrap; source aliases must not hide missing exports.
const queuePolicy = await import(join(dist, 'entries/queue/queueConfig.js'));

for (const name of ['resolveQueueConfig', 'snapshotQueueRetryPolicy', 'readQueueVisibilityMs']) {
	assert.equal(typeof queuePolicy[name], 'function', `Queue policy artifact is missing ${name}`);
}

assert.equal(
	'queueConfig' in queuePolicy,
	false,
	'Queue policy must not expose the removed ambient getter',
);
const capturedPolicy = queuePolicy.resolveQueueConfig({
	QUEUE_MAX_ATTEMPTS: '2',
	QUEUE_BACKOFF_MS: '0',
});

assert.equal(capturedPolicy.maxAttempts, 2);
assert(Object.isFrozen(capturedPolicy), 'Queue policy must be immutable');
console.log(
	`Standalone canonical artifacts OK (${canonical.size}; packed identity is checked separately).`,
);
