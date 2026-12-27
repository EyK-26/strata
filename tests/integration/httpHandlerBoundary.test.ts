import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { PolicyGate } from '#core/auth/policy';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { createDatabaseBindings } from '#core/database/bindings';
import { createApplication } from '#core/runtime/application';
import { createStorageDriver, StorageManager } from '#core/storage/storage';

import type { RuntimeSettings } from '../../src/bootstrap/config';
import {
	APPLICATION_SETTINGS,
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_POLICY_GATE_TOKEN,
} from '../../src/bootstrap/config';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { HTTP_PERSISTENCE_OPTIONS } from '../../src/bootstrap/httpPersistence';
import {
	dispatchOwnedRoute,
	isScimRoute,
	ownedHttpRoute,
	ownedPublicHttpRoute,
} from '../../src/bootstrap/ownedHttpRoute';
import type {
	BusinessRequestPorts,
	HttpPersistenceOptions,
} from '../../src/bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { ServiceContainer } from '../../src/core/contracts/container';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';
import { openingRoute } from '../helpers/openingRoute';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { sharedThrottles } from '../helpers/sharedThrottles';

const message = 'HTTP route handler must be a function.';

const isHandlerError = (error: unknown) => error instanceof TypeError && error.message === message;

async function fixture() {
	const database = await createIsolatedPostgres('b4_handler');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			main: isolatedConnection(database),
		}),
	});

	await startIsolatedPostgresApplication(app, [database]);
	const counts = { service: 0, config: 0, invoke: 0, metadata: 0, option: 0, property: 0 };

	const config = new Proxy(runtimeSettings(), {
		get: (settings, key: keyof RuntimeSettings) => {
			counts.config++;

			return settings[key];
		},
	});

	const original = new ServiceContainer();

	original.set(APPLICATION_SETTINGS, config);
	original.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());
	original.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles());
	original.set(CORE_ABILITY_CHECKER_TOKEN, { tokenCan: () => true, requireAbility: () => {} });
	const http: HttpPersistenceOptions = {
		tenancy: 'none',
		production: false,
		allowTenantDevHeaders: false,
		features: { viewsEnabled: false, emailVerificationRequired: false },
		passwordConfirmation: {
			cookieName: 'boundary_confirm',
			secret: 'boundary-fixture-secret',
			ttlSeconds: 300,
		},
		signatureSecret: 'boundary-fixture-secret',
		metadata: () => {
			counts.metadata++;

			return {
				authenticate: async () => ({ status: 'absent', user: null, credentialSource: null }),
				memberships: async () => [],
				workspaceAbilities: () => [],
				tenant: async () => null,
			};
		},
	};

	original.set(HTTP_PERSISTENCE_OPTIONS, http);
	const container = new Proxy(original, {
		get(target, property) {
			const value = Reflect.get(target, property);

			if (
				typeof value === 'function' &&
				['has', 'get', 'resolve', 'make'].includes(String(property))
			) {
				return (...args: unknown[]) => {
					counts.service++;

					return Reflect.apply(value, target, args);
				};
			}

			return value;
		},
	});

	const canonical = createPersistenceInvocation(app);

	const kernel = createHttpKernel({
		container,
		cache: new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
		storage: new StorageManager(createStorageDriver({ driver: 'local', rootDirectory: 'storage' })),
		invoke: (envelope, work) => {
			counts.invoke++;

			return canonical(envelope, work);
		},
	});

	Object.keys(counts).forEach((key) => {
		counts[key as keyof typeof counts] = 0;
	});

	return {
		kernel,
		counts,
		async close() {
			assert.equal((await app.stop()).successful, true);
		},
	};
}

test('real kernel rejects original malformed handlers before configuration, service, throttle or guest-wrapper effects', async () => {
	const { kernel, counts, close } = await fixture();

	const invalidProxy = new Proxy(
		{},
		{
			get() {
				counts.property++;
				throw new Error('Must not read malformed handler properties');
			},
			getOwnPropertyDescriptor() {
				counts.property++;
				throw new Error('Must not inspect malformed handler metadata');
			},
		},
	);

	const options = {
		get auth(): 'account' {
			counts.option++;

			return 'account';
		},
	};

	const webOptions = {
		get surface(): 'web' {
			counts.option++;

			return 'web';
		},
		get auth(): 'account' {
			counts.option++;

			return 'account';
		},
	};

	// Representative entry families, not every wrapper/value combination.
	const attempts: Array<[string, () => unknown]> = [
		['run', () => kernel.run(new Request('http://example.test'), null as never)],
		[
			'composed explicit metadata',
			() => kernel.route(undefined as never, { surface: 'api', identity: true, scim: [] }),
		],
		['public document', () => kernel.document(new Response('invalid direct response') as never)],
		['group throttle allocation', () => kernel.route(7 as never)],
		['password configuration', () => kernel.route({} as never, { passwordConfirm: true })],
		[
			'web password configuration',
			() =>
				kernel.route(null as never, { surface: 'web', auth: 'verified', passwordConfirm: true }),
		],
		[
			'ability service',
			() => kernel.route(invalidProxy as never, { auth: 'required', ability: 'notes.view' }),
		],
		[
			'web ability service',
			() =>
				kernel.route(undefined as never, {
					surface: 'web',
					auth: 'verified',
					ability: 'notes.view',
				}),
		],
		[
			'policy service',
			() =>
				kernel.route(new Response('invalid') as never, {
					policy: { resource: 'notes', action: 'viewAny' },
				}),
		],
		['register throttle', () => kernel.route({} as never, { throttle: 'register' })],
		['signature configuration', () => kernel.route(null as never, { signed: true })],
		['guest closure', () => kernel.route(invalidProxy as never, { surface: 'web', auth: 'guest' })],
		['account option', () => kernel.route(undefined as never, options)],
		['web account option', () => kernel.route({} as never, webOptions)],
		[
			'web admin group',
			() => kernel.route(null as never, { surface: 'web', auth: 'verified', admin: true }),
		],
		['verified group', () => kernel.route({} as never, { auth: 'verified' })],
		['admin group', () => kernel.route(1 as never, { auth: 'required', admin: true })],
		['SCIM metadata', () => kernel.route(invalidProxy as never, { scim: [] })],
		['identity metadata', () => kernel.route(null as never, { surface: 'web', identity: true })],
	];

	try {
		for (const [name, attempt] of attempts) {
			assert.throws(attempt, isHandlerError, name);
			assert.deepEqual(
				counts,
				{ service: 0, config: 0, invoke: 0, metadata: 0, option: 0, property: 0 },
				`${name} must reject before any supplied effect`,
			);
		}
	} finally {
		await close();
	}
});

test('owned route constructors and metadata readers reject nonfunctions without descriptor traps or entry', async () => {
	let traps = 0;

	let entries = 0;

	const invalid = new Proxy(
		{},
		{
			getOwnPropertyDescriptor() {
				traps++;
				throw new Error('Descriptor trap');
			},
		},
	);

	const handler = () => new Response('valid');

	const enter = async () => {
		entries++;

		return new Response('entered');
	};

	assert.equal(isScimRoute(invalid), false);
	assert.throws(() => ownedHttpRoute(invalid as never, enter), isHandlerError);
	assert.throws(() => ownedHttpRoute(openingRoute(handler), invalid as never), isHandlerError);
	assert.throws(() => ownedPublicHttpRoute(null as never, enter), isHandlerError);
	assert.throws(() => ownedPublicHttpRoute(handler, undefined as never), isHandlerError);
	assert.equal(traps, 0);
	assert.equal(entries, 0);
	// The native dispatch fallback intentionally accepts static/opaque values.
	assert.equal(
		await dispatchOwnedRoute(invalid, new Request('http://example.test'), () => undefined),
		undefined,
	);
	assert.equal(
		await dispatchOwnedRoute(
			new Response('static'),
			new Request('http://example.test'),
			() => undefined,
		),
		undefined,
	);
	assert.equal(traps, 0);
});

test('valid no-argument, asynchronous and narrow-request handlers keep original owned ports and frozen annotations', async () => {
	const { kernel, counts, close } = await fixture();

	interface NarrowRequest extends Request {
		readonly boundaryTag: 'narrow';
	}

	const request: NarrowRequest = Object.assign(new Request('http://example.test/narrow'), {
		boundaryTag: 'narrow' as const,
	});

	const handle = async (original: NarrowRequest, ports: BusinessRequestPorts) => {
		assert.equal(original, request);
		assert.equal(original.boundaryTag, 'narrow');
		// PostgreSQL results carry command metadata; compare the rows themselves.
		assert.deepEqual(
			Array.from(await ports.database.execute({ text: 'SELECT 23 AS value', params: [] })),
			[{ value: 23 }],
		);

		return new Response('narrow');
	};

	try {
		const route = ownedHttpRoute(openingRoute(handle), (req, entry) =>
			kernel.run(req, (same, ports) => entry(same, async (work) => work(same, ports))),
		);

		assert.equal(await (await route(request)).text(), 'narrow');
		assert.equal(counts.invoke, 2, 'The identity phase and the work, once each');
		assert.equal(counts.metadata, 1);
		assert.equal(
			await (
				await kernel.route(() => new Response('no-argument'), { surface: 'api' })(request)
			).text(),
			'no-argument',
		);
		const publicRoute = ownedPublicHttpRoute(
			async () => new Response('public async'),
			async (req, work) => work(req),
		);

		assert.equal(await (await publicRoute(request)).text(), 'public async');
		const annotated = kernel.route(handle, { surface: 'web', identity: true });

		assert.equal(isScimRoute(annotated), false);
		assert.equal(isScimRoute(kernel.route(handle, { scim: [] })), true);
		assert.throws(() => kernel.route(handle, { identity: true, scim: [] }), /cannot be combined/);
		assert.throws(() => kernel.route(annotated), /composed once/);
		assert.throws(() => kernel.route(publicRoute), /composed once/);
	} finally {
		await close();
	}
});
