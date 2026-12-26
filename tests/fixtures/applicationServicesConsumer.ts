import assert from 'node:assert/strict';

import { createMailBindings } from '#bootstrap/bindings/mail';
import { createStorageBindings } from '#bootstrap/bindings/storage';
import { CACHE_TOKEN as bootstrapCacheToken } from '#bootstrap/config';
import { createServiceToken as bootstrapToken } from '#bootstrap/contracts';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { CACHE_TOKEN, CACHE_TOKEN as cacheToken } from '#core/cache/tokens';
import { configInteger, parseApplicationConfig } from '#core/config/applicationConfig';
import { CORE_EXECUTION_CONTEXT_TOKEN } from '#core/contracts/executionContext';
import * as Execution from '#core/contracts/executionContext';
import {
	CACHE_TOKEN as serviceToken,
	MAIL_TOKEN,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import { aliasService, resourceService, service, valueService } from '#core/contracts/services';
import * as Services from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import * as Tokens from '#core/contracts/token';
import * as Mail from '#core/mail/mailer';
import * as Runtime from '#core/runtime/application';
import { type CommandScope, createApplication } from '#core/runtime/application';
import * as Storage from '#core/storage/storage';
import * as Views from '#core/view/index';

const safe = await Views.renderWebErrorHtml({ status: 422, title: 'safe', message: '<script>' });
assert.ok(safe.includes('&lt;script&gt;'));
assert.equal('configureWebErrorView' in Views, false);
assert.equal('configureWebLayoutData' in Views, false);

const first = createServiceToken<number>('same-label');
const second = bootstrapToken<number>('same-label');
const Alias = Tokens.createServiceToken<number>('alias');
const Result = Tokens.createServiceToken<number>('result');
const Scoped = createServiceToken<{ context: Runtime.ExecutionContext; result: number }>(
	'execution',
);
const ContextAlias = Tokens.createServiceToken<Runtime.ExecutionContext>('context alias');
let executionFactories = 0;
const ExecutionResource = Tokens.createServiceToken<{ executionId: string }>(
	'packed execution resource',
);
const ExecutionResourceAlias = Tokens.createServiceToken<{ executionId: string }>(
	'packed execution alias',
);
const executionResourceEvents: string[] = [];
const executionResourceOpened: object[] = [];
const executionResourceClosed: object[] = [];
assert.equal(CORE_EXECUTION_CONTEXT_TOKEN, Execution.CORE_EXECUTION_CONTEXT_TOKEN);
assert.equal(Runtime.CORE_EXECUTION_CONTEXT_TOKEN, Execution.CORE_EXECUTION_CONTEXT_TOKEN);
const Managed = Tokens.createServiceToken<{ count: number }>('packed managed');
const ManagedAlias = Tokens.createServiceToken<{ count: number }>('packed managed alias');
const managedValue = { count: 9 };
const managedLifecycle: string[] = [];
let managedOpens = 0;
const settings = parseApplicationConfig(
	{ PORT: { required: true, integer: true } },
	{ PORT: '42' },
	(input) => ({ port: configInteger('PORT', input.PORT) }),
);
const Settings = Tokens.createServiceToken<typeof settings>('settings');
const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache()));
const sent: Mail.MailMessage[] = [];
const objects = new Map<string, Uint8Array>();

/** Installed in isolation, so this consumer carries its own complete custom driver. */
function memoryStorageDriver(store: Map<string, Uint8Array>): Storage.StorageDriver {
	return {
		async put(path, contents) {
			store.set(path, typeof contents === 'string' ? new TextEncoder().encode(contents) : contents);
			return path;
		},
		async get(path) {
			return store.get(path) ?? null;
		},
		async delete(path) {
			store.delete(path);
		},
		async exists(path) {
			return store.has(path);
		},
		async readStream(path) {
			const bytes = store.get(path);

			return bytes === undefined
				? null
				: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes);
							controller.close();
						},
					});
		},
		async writeStream(path, contents) {
			const blob = contents instanceof Blob ? contents : await Bun.readableStreamToBlob(contents);

			store.set(path, new Uint8Array(await blob.arrayBuffer()));
			return path;
		},
	};
}
const app = createApplication({
	providers: [],
	services: [
		...createMailBindings({
			driver: 'custom',
			mail: {
				async send(message) {
					sent.push(message);
				},
			},
		}),
		...createStorageBindings({
			driver: 'custom',
			storage: memoryStorageDriver(objects),
		}),
		resourceService(Managed, {
			lifetime: 'application',
			dependencies: [second],
			create(value): Runtime.ResourceSpec<{ count: number }> {
				assert.equal(value, 2);
				return {
					name: 'packed managed',
					open(): Runtime.OpenOutcome<{ count: number }> {
						managedOpens++;
						managedLifecycle.push('open');
						return { ok: true, value: managedValue };
					},
					stop(value) {
						assert.equal(value, managedValue);
						managedLifecycle.push('stop');
					},
					drain(value) {
						assert.equal(value, managedValue);
						managedLifecycle.push('drain');
					},
					flush(value) {
						assert.equal(value, managedValue);
						managedLifecycle.push('flush');
					},
					close(value) {
						assert.equal(value, managedValue);
						managedLifecycle.push('close');
					},
				};
			},
		}),
		Services.aliasService(ManagedAlias, Managed),
		valueService(first, 1),
		aliasService(ContextAlias, Runtime.CORE_EXECUTION_CONTEXT_TOKEN),
		Services.resourceService(ExecutionResource, {
			lifetime: 'execution',
			dependencies: [Execution.CORE_EXECUTION_CONTEXT_TOKEN, Managed],
			create(context, backing): Runtime.ResourceSpec<{ executionId: string }> {
				assert.equal(backing, managedValue);
				const handle = { executionId: context.executionId };
				return {
					name: 'packed execution resource',
					open() {
						executionResourceOpened.push(handle);
						executionResourceEvents.push('open');
						return { ok: true, value: handle };
					},
					close(value, cleanup) {
						assert.equal(value, handle);
						assert.equal(cleanup.reason, 'execution-complete');
						assert.notEqual(cleanup.signal, context.signal);
						executionResourceClosed.push(value);
						executionResourceEvents.push('close');
					},
				};
			},
		}),
		aliasService(ExecutionResourceAlias, ExecutionResource),
		Services.service(Scoped, {
			lifetime: 'execution',
			dependencies: [Execution.CORE_EXECUTION_CONTEXT_TOKEN, Result, ExecutionResourceAlias],
			create: async (context, result, handle) => {
				assert.equal(handle.executionId, context.executionId);
				executionFactories++;
				return { context, result };
			},
		}),
		Services.valueService(second, 2),
		Services.valueService(Settings, settings),
		aliasService(Alias, first),
		Services.valueService(cacheToken, cache),
		service(Result, {
			lifetime: 'application',
			dependencies: [Alias, second, Settings],
			create: (a, b, config) => a + b + config.port,
		}),
	],
	overrides: [Services.valueService(first, 5)],
});
let saved: CommandScope | undefined;
let joinedTasks = 0;
const taskResourceEvents: string[] = [];
const packedTaskResource = (name: string): Runtime.ResourceSpec<{ name: string }> => {
	const handle = { name };
	return {
		name,
		open: () => {
			taskResourceEvents.push(`${name}.open`);
			return { ok: true, value: handle };
		},
		close(value, context) {
			assert.equal(value, handle);
			assert.equal(context.reason, 'task-complete');
			taskResourceEvents.push(`${name}.close`);
		},
	};
};
try {
	await app.start();
	assert.equal(executionFactories, 0);
	const contexts: Runtime.ExecutionContext[] = [];
	await app.run(async (scope) => {
		saved = scope;
		const mail = scope.resolve(MAIL_TOKEN);
		assert.equal(mail, scope.resolve(Mail.MAIL_TOKEN));
		await mail.send({ to: 'fixture@example.test', subject: 'packed identity', body: 'owned mail' });
		assert.equal(sent.length, 1);
		const storage = scope.resolve(STORAGE_TOKEN);
		assert.equal(storage, scope.resolve(Storage.STORAGE_TOKEN));
		await storage.put('identity.txt', 'owned storage');
		assert.equal(
			new TextDecoder().decode((await storage.get('identity.txt')) ?? undefined),
			'owned storage',
		);
		assert.equal(await storage.delete('identity.txt'), undefined);
		const executionHandle = scope.resolve(ExecutionResourceAlias);
		assert.equal(scope.resolve(ExecutionResource), executionHandle);
		await scope.acquire(packedTaskResource('root'));
		assert.equal(scope.resolve(ManagedAlias), managedValue);
		assert.equal(scope.resolve(Managed), managedValue);
		assert.equal(executionFactories, 1);
		assert.equal(scope.resolve(Scoped).context, scope.context);
		assert.equal(scope.resolve(Scoped).result, 49);
		assert.equal(scope.resolve(ContextAlias), scope.context);
		assert.equal(scope.resolve(CORE_EXECUTION_CONTEXT_TOKEN), scope.context);
		assert.equal(scope.context.signal, scope.signal);
		contexts.push(scope.context);
		const childOutcome = await scope.spawn(async (child) => {
			assert.equal(child.context, scope.context);
			assert.equal(child.resolve(ExecutionResourceAlias), executionHandle);
			assert.equal(child.resolve(Scoped), scope.resolve(Scoped));
			joinedTasks++;
			await child.acquire(packedTaskResource('child'));
			return child.spawn((grandchild) => {
				joinedTasks++;
				assert.equal(grandchild.resolve(Scoped), child.resolve(Scoped));
				return 49;
			});
		});
		assert.equal(Object.isFrozen(childOutcome), true);
		assert.equal(
			taskResourceEvents.includes('child.close'),
			true,
			'packed child cleanup precedes public outcome',
		);
		assert.equal(
			taskResourceEvents.includes('root.close'),
			false,
			'packed parent resource survives child outcome',
		);
		assert.deepEqual(childOutcome, { ok: true, value: { ok: true, value: 49 } });
		assert.equal(scope.resolve(Alias), 5);
		assert.equal(scope.resolve(second), 2);
		assert.equal(scope.resolve(Result), 49);
		assert.equal(scope.resolve(CACHE_TOKEN), cache);
		assert.equal(scope.resolve(bootstrapCacheToken), cache);
		assert.equal(await scope.resolve(serviceToken).remember('identity', async () => 7), 7);
	});
	assert.throws(() => saved?.resolve(Result));
	assert.deepEqual(
		executionResourceEvents,
		['open', 'close'],
		'packed execution binding cleanup precedes first run resolution',
	);
	assert.deepEqual(
		taskResourceEvents,
		['root.open', 'child.open', 'child.close', 'root.close'],
		'packed root cleanup precedes run resolution',
	);
	await app.run(
		{ kind: 'job', actor: { kind: 'system', policy: 'packed-worker' }, metadata: { packed: true } },
		(scope) => {
			assert.equal(executionFactories, 2);
			assert.equal(scope.resolve(Scoped).context, scope.context);
			assert.equal(scope.context.actor?.kind, 'system');
			assert.deepEqual(scope.context.metadata, { packed: true });
			contexts.push(scope.context);
		},
	);
	assert.notEqual(contexts[0], contexts[1]);
	assert.equal(
		new Set(executionResourceOpened).size,
		2,
		'packed runs own distinct execution resource instances',
	);
	assert.equal(executionResourceClosed.length, 2);
	assert.deepEqual(new Set(executionResourceClosed), new Set(executionResourceOpened));
	assert.deepEqual(executionResourceEvents, ['open', 'close', 'open', 'close']);
	assert.notEqual(contexts[0]?.executionId, contexts[1]?.executionId);
	assert.equal((await app.stop()).successful, true);
	assert.equal(managedOpens, 1, 'packed aliases share one managed acquisition');
	assert.deepEqual(managedLifecycle, ['open', 'stop', 'drain', 'flush', 'close']);
	console.log(
		JSON.stringify({
			managedOpens,
			managedLifecycle,
			executionFactories,
			executionResourceOpens: executionResourceOpened.length,
			executionResourceEvents,
			joinedTasks,
			taskResourceEvents,
			expiredResolver: true,
		}),
	);
} finally {
	await app.stop();
	await cache.close();
}
