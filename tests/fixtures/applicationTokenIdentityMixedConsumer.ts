import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { CORE_EXECUTION_CONTEXT_TOKEN as canonicalContext } from '@getstrata/core/contracts/executionContext';

/** Intentionally MIXED WORKSPACE source/built regression, not clean packed evidence. */
import { CORE_EXECUTION_CONTEXT_TOKEN as sourceContext } from '../../src/core/contracts/executionContext';

const repository = resolve(import.meta.dir, '../..');
const core = await import(
	pathToFileURL(join(repository, 'packages/strata-core/dist/index.js')).href
);
if (process.argv[2] === 'execution') {
	const runtime = await import(
		pathToFileURL(join(repository, 'packages/strata-core/dist/entries/runtime/application.js')).href
	);
	// Built consumers externalize the public canonical specifier to the source owner.
	// Direct disk imports of the standalone built owner are proved in packed consumers.
	for (const token of [
		core.CORE_EXECUTION_CONTEXT_TOKEN,
		runtime.CORE_EXECUTION_CONTEXT_TOKEN,
		canonicalContext,
	])
		assert.equal(token, sourceContext);
	const Scoped = core.createServiceToken('mixed execution value');
	let eagerFactories = 0;
	const app = runtime.createApplication({
		providers: [],
		services: [
			core.service(Scoped, {
				lifetime: 'execution',
				dependencies: [sourceContext],
				create: async (context: unknown) => {
					eagerFactories++;
					return { context };
				},
			}),
		],
	});
	const contexts: unknown[] = [];
	try {
		await app.start();
		assert.equal(eagerFactories, 0);
		for (let index = 0; index < 2; index++)
			await app.run(
				(scope: { context: unknown; resolve(token: unknown): { context: unknown } }) => {
					assert.equal(eagerFactories, index + 1);
					assert.equal(scope.resolve(Scoped).context, scope.context);
					for (const token of [
						core.CORE_EXECUTION_CONTEXT_TOKEN,
						runtime.CORE_EXECUTION_CONTEXT_TOKEN,
						sourceContext,
					])
						assert.equal(scope.resolve(token), scope.context);
					contexts.push(scope.context);
				},
			);
		assert.notEqual(contexts[0], contexts[1]);
		console.log(
			JSON.stringify({
				evidence: 'mixed-workspace-source-built',
				contextIdentity: true,
				eagerFactories,
				isolatedContexts: true,
			}),
		);
	} finally {
		await app.stop();
	}
} else if (process.argv[2] === 'dialect') {
	const table = core.defineTable({
		name: 'identity_rows',
		primaryKey: 'id',
		columns: ['id', 'label'],
	});
	const query = core.buildSelectQuery(core.currentSqlDialect(), table, { where: { id: 7 } });
	assert.ok(query.text.includes('$1'), `Missing PostgreSQL placeholder: ${query.text}`);
	assert.equal(query.text.includes('?'), false);
	assert.deepEqual(query.params, [7]);
	console.log(
		JSON.stringify({ evidence: 'mixed-workspace-source-built', dialect: 'pgsql', query }),
	);
}
