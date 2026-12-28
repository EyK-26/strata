/**
 * The server entrypoint on a port that is taken, with a service that fails to close: the startup
 * cause and the close failure both stay inspectable, and everything else is released.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { bootApplication, serveApplication } from '@getstrata/framework/application';

import { built, cleanupError, events, resources } from './state.ts';

function leaves(error: unknown, seen = new Set<unknown>()): Error[] {
	if (!(error instanceof Error) || seen.has(error)) {
		return [];
	}

	seen.add(error);

	return [
		error,
		...(error instanceof AggregateError ? error.errors.flatMap((e) => leaves(e, seen)) : []),
		...leaves(error.cause, seen),
	];
}

const occupier = Bun.serve({
	hostname: '127.0.0.1',
	port: 0,
	fetch: () => new Response('owned-occupier'),
});

try {
	assert.ok(occupier.port);
	process.env.PORT = String(occupier.port);
	process.env.HOST = '127.0.0.1';
	const { default: definition } = await import(new URL('../app.ts', import.meta.url).href);

	// A server entrypoint reports a boot failure and exits 1; record the exit here so the
	// probe can inspect the original error the entrypoint rethrows after it.
	const exit = Object.getOwnPropertyDescriptor(process, 'exit');

	const exits: unknown[] = [];

	let error: unknown;

	Object.defineProperty(process, 'exit', {
		configurable: true,
		writable: true,
		value: (code?: number) => {
			exits.push(code);
		},
	});

	try {
		// No `server`: the listener is the one PORT names, which is taken.
		await serveApplication(
			() =>
				bootApplication(definition, {
					mode: 'http',
					migrate: false,
					root: join(import.meta.dir, '../..'),
				}),
			{ exitOnFailure: true },
		);
	} catch (caught) {
		error = caught;
	} finally {
		assert.ok(exit);
		Object.defineProperty(process, 'exit', exit);
	}

	assert.deepEqual(exits, [1], 'The entrypoint exits 1 when startup fails.');
	const native = leaves(error).find((value) => Reflect.get(value, 'code') === 'EADDRINUSE');

	assert.ok(native, 'The entrypoint rejects with the native bind failure');
	assert.equal((error as Error).cause, native, 'The entrypoint preserves the original cause');
	assert.ok(leaves(error).includes(cleanupError), 'The close failure remains inspectable');
	assert.equal(built.controllers, 1);
	assert.deepEqual(events, ['A.acquire', 'B.acquire', 'B.close', 'A.close']);
	for (const resource of resources) {
		assert.equal(resource.closed, 1);
		const witness = Bun.serve({
			hostname: '127.0.0.1',
			port: resource.port,
			fetch: () => new Response('owned-rebind'),
		});

		await witness.stop(true);
	}

	assert.equal(await (await fetch(occupier.url)).text(), 'owned-occupier');
} finally {
	await occupier.stop(true);
	await Promise.all(resources.map((resource) => resource.server.stop(true)));
}
