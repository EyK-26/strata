import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { resolveTokenPepper } from '#core/auth/tokenHash';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import type { ExecutionEnvelope } from '#core/contracts/application';
import type { AuthUserRecord } from '#core/contracts/authUserDirectory';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { ForbiddenError } from '#core/errors/http';
import { createApplication } from '#core/runtime/application';
import { hashRecoveryCode } from '#core/security/recoveryCodes';
import { createStorageDriver, StorageManager } from '#core/storage/storage';

import { createMetadataAuthManager } from '../../src/bootstrap/auth/metadataAuthManager';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import {
	createHttpPersistence,
	HTTP_PERSISTENCE_OPTIONS,
} from '../../src/bootstrap/httpPersistence';
import { ownedHttpRoute } from '../../src/bootstrap/ownedHttpRoute';
import type {
	BusinessRequestPorts,
	HttpPersistenceOptions,
} from '../../src/bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { ServiceContainer } from '../../src/core/contracts/container';
import { authDirectory } from '../helpers/authDirectory';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';
import { memberRoute } from '../helpers/routeRules';
import { stubSessionGuard } from '../helpers/stubSessionGuard';

test('BP7 actual API and web wrappers roll back writes before error conversion and Basic recovery authenticates once', async () => {
	const { app, database } = await isolatedApplication();

	await startIsolatedPostgresApplication(app, [database]);
	const canonical = createPersistenceInvocation(app);

	// Explicit unit policy injection: real canonical transactions, no PostgreSQL GUC claim.
	const envelopes: ExecutionEnvelope[] = [];

	const invoke: PersistenceInvocation = (envelope, work) => {
		envelopes.push(envelope);

		return canonical(envelope, (ports) =>
			work({
				...ports,
				policy: { run: (selected, _policy, callback) => selected.transaction(callback) },
			}),
		);
	};

	const recovery = '1111-2222-3333-4444-5555-6666-7777-8888';

	const password = await Bun.password.hash('correct-password', { algorithm: 'bcrypt', cost: 4 });

	let consumption = 0;

	let sessionReads = 0;

	let handlers = 0;

	let forbiddenPolicyEffects = 0;

	const workspace = { id: 1, slug: 'one', plan: 'free' as const, region: 'eu' as const };

	const container = new ServiceContainer();

	const options: HttpPersistenceOptions = {
		workspaces: true,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata(ports) {
			const find = async () => {
				const rows = await ports.database.execute<AuthUserRecord>({
					text: 'SELECT id, email, role, password, mfa_enabled, mfa_recovery_codes, TRUE AS is_active, 0 AS auth_version FROM users WHERE id=1',
					params: [],
				});

				const record = present(rows[0]);

				return { ...record, mfa_enabled: true };
			};

			const manager = createMetadataAuthManager(
				authDirectory({ findByEmail: find }),
				{
					apiTokens: true,
					basic: true,
					mfaSecrets: createMfaSecretCodec({
						APP_ENV: 'test',
						KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
					}),
					tokenPepper: resolveTokenPepper(process.env),
					production: false,
					allowDevHeaders: true,
					sessionGuard: stubSessionGuard(() => {
						sessionReads++;

						return {
							id: 1,
							role: 'admin',
							isActive: true,
							authVersion: 0,
							abilities: ['*'],
						};
					}),
					abilities: { admin: ['*'], member: [] },
					roleAbilities: () => ['*'],
				},
				async (id, write) => {
					consumption++;
					assert.equal(id, 1);
					await ports.database.transaction(write);
				},
			);

			return {
				authenticate: (request) => manager.authenticate(request),
				memberships: async () => [{ workspace_id: 1, role: 'member' as const }],
				workspaceAbilities: () => [],
				workspace: async (id) => (id === 1 ? workspace : null),
			};
		},
	};

	container.set(HTTP_PERSISTENCE_OPTIONS, {
		csrf: csrfOptionsFromEnvironment(process.env),
		...options,
	});
	const kernel = createHttpKernel({
		invoke,
		container,
		cache: new CacheRepository(new SimpleCache(60_000, 20)),
		storage: new StorageManager(createStorageDriver({ driver: 'local', rootDirectory: 'storage' })),
	});

	const plain = async () => Response.json({ plain: true });

	assert.throws(
		() => kernel.route(plain, { surface: 'web', identity: ['bypass'] as never }),
		/Invalid identity route policy modes/,
	);

	assert.throws(
		() => kernel.route(kernel.route(plain, { surface: 'web', identity: true }), { scim: [] }),
		'SCIM cannot retain an identity-operation grant through nesting',
	);
	assert.throws(
		() => kernel.route(kernel.route(plain, { scim: [] }), { surface: 'web', identity: true }),
		'Reverse wrapper order cannot mix SCIM with identity grants',
	);
	try {
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			await db.execute({
				text: 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, password TEXT, mfa_enabled INTEGER, mfa_recovery_codes TEXT)',
				params: [],
			});
			await db.execute({
				text: "INSERT INTO users VALUES (1,'test@example.test','admin',$1,1,$2)",
				params: [
					password,
					JSON.stringify([hashRecoveryCode(recovery, resolveTokenPepper(process.env))]),
				],
			});
			await db.execute({ text: 'CREATE TABLE business_rows (id INTEGER PRIMARY KEY)', params: [] });
		});
		const handler = async (request: Request, ports: BusinessRequestPorts) => {
			handlers++;
			await assert.rejects(async () =>
				ports.policy.run(
					ports.database,
					{ kind: 'identifier', identifier: 'forbidden@example.test' },
					() => {
						forbiddenPolicyEffects++;
					},
				),
			);
			assert.equal((await ports.auth.requireUser(request)).id, 1);
			assert.equal((await ports.auth.requireUser()).id, 1);
			assert.equal((await ports.auth.resolve(request))?.id, 1);
			await assert.rejects(
				ports.auth.resolve(new Request(request.url)),
				'A foreign Request cannot borrow established identity',
			);
			await ports.database.execute({
				text: 'INSERT INTO business_rows VALUES ($1)',
				params: [handlers],
			});
			throw new ForbiddenError('after-write failure');
		};

		const basic = `Basic ${Buffer.from('test@example.test:correct-password').toString('base64')}`;

		const api = await enterTransport(kernel.route(handler, { auth: 'required' }))(
			new Request('http://example.test/api', {
				headers: {
					authorization: basic,
					'x-mfa-code': recovery,
					'x-workspace-id': '1',
					accept: 'application/json',
				},
			}),
		);

		assert.equal(
			api.status,
			403,
			JSON.stringify({ consumption, handlers, sessionReads, body: await api.clone().text() }),
		);
		assert.equal(
			consumption,
			1,
			'Metadata and repeated business guards consume one recovery proof once',
		);
		assert.equal(sessionReads, 0, 'Basic proof cannot fall through to configured session');
		const web = await enterTransport(kernel.route(handler, { surface: 'web' }))(
			new Request('http://example.test/web', {
				headers: { 'x-workspace-id': '1', accept: 'application/json' },
			}),
		);

		assert.equal(web.status, 403);
		for (const authorization of [basic, 'Bearer invalid-supplied-proof']) {
			const denied = await enterTransport(kernel.route(handler, { auth: 'required' }))(
				new Request('http://example.test/denied', {
					headers: {
						authorization,
						'x-mfa-code': recovery,
						'x-workspace-id': '1',
						'x-user-id': '1',
						'x-user-role': 'admin',
						accept: 'application/json',
					},
				}),
			);

			assert.equal(
				denied.status,
				401,
				'Invalid/replayed proof must not fall through to session or dev identity',
			);
		}

		assert.equal(handlers, 2);
		assert.equal(forbiddenPolicyEffects, 0);
		assert.equal(consumption, 1);
		assert.equal(sessionReads, 1);
		await app.run(async (scope) => {
			assert.deepEqual(
				await rowsOf(
					scope
						.resolve(DATABASE_SESSION_TOKEN)
						.execute({ text: 'SELECT id FROM business_rows', params: [] }),
				),
				[],
				'Actual API/web route error formatters cannot commit failed writes',
			);
		});
		const beforeIdentity = envelopes.length;

		const identity = enterTransport(
			kernel.route(
				async (_request, ports) => {
					assert.equal(
						'requestRollback' in ports.database,
						false,
						'Identity operation starts on selected root, not normal workspace transaction',
					);
					await assert.rejects(async () =>
						ports.policy.run(ports.database, { kind: 'bypass' } as never, () => {
							forbiddenPolicyEffects++;
						}),
					);

					return ports.policy.run(
						ports.database,
						{ kind: 'identifier', identifier: 1 },
						async (child) => {
							assert.notEqual(child, ports.database);
							await assert.rejects(async () =>
								ports.database.execute({ text: 'SELECT id FROM business_rows', params: [] }),
							);
							await child.execute({ text: 'INSERT INTO business_rows VALUES (77)', params: [] });

							return Response.json({ identity: true });
						},
					);
				},
				{ identity: true, auth: 'required' },
			),
		);

		const identityResponse = await identity(
			new Request('http://example.test/identity', {
				headers: { accept: 'application/json', 'x-workspace-id': '1' },
			}),
		);

		assert.equal(identityResponse.status, 200);
		assert.deepEqual(
			envelopes.slice(beforeIdentity).map((envelope) => envelope.metadata?.phase),
			['metadata', 'identity-operation'],
			'A signed-in identity route enters no business invocation',
		);
		const identityEnvelope = envelopes.at(-1);

		assert.equal(identityEnvelope?.actor?.kind, 'system');

		if (identityEnvelope?.actor?.kind === 'system') {
			assert.equal(identityEnvelope.actor.policy, 'http.identity-operation');
		}

		assert.equal(forbiddenPolicyEffects, 0);

		let nativeEntries = 0;

		let nativeCalls = 0;

		let selectedPorts: BusinessRequestPorts | undefined;

		let selectedRequest: Request | undefined;

		const nativeRoute = ownedHttpRoute(
			openingRoute(async (request, ports) => {
				nativeCalls++;
				assert.equal(request, selectedRequest);
				assert.equal(ports, selectedPorts);
				assert.equal((await ports.auth.requireUser(request)).id, 1);
				const rows = await ports.database.execute<{ value: number }>({
					text: 'SELECT 1 AS value',
					params: [],
				});

				assert.equal(rows[0]?.value, 1);

				return new Response('native owned ports');
			}),
			async (request, entry) => {
				nativeEntries++;

				return kernel.route((sameRequest, ports) => {
					selectedRequest = sameRequest;
					selectedPorts = ports;

					return entry(sameRequest, async (work) => work(sameRequest, ports));
				})(request);
			},
		);

		const nativeServer = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: enterTransport(nativeRoute),
		});

		try {
			const response = await fetch(`http://127.0.0.1:${nativeServer.port}/native-owned`, {
				headers: { accept: 'application/json', 'x-workspace-id': '1' },
			});

			assert.equal(response.status, 200);
			assert.equal(await response.text(), 'native owned ports');
			assert.equal(nativeEntries, 1);
			assert.equal(nativeCalls, 1);
		} finally {
			await nativeServer.stop(true);
		}
	} finally {
		await app.stop();
	}
});

/** An application whose only connection is a fresh PostgreSQL database that its stop drops. */
async function isolatedApplication() {
	const database = await createIsolatedPostgres('b3_http');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		// Nested routes hold a second connection while their enclosing transaction is open.
		services: createDatabaseBindings({
			main: isolatedConnection(database, 6),
		}),
	});

	return { app, database };
}

/** PostgreSQL results are arrays with result metadata; compare only the rows. */
function rowsOf<T>(rows: Promise<readonly T[]>): Promise<T[]> {
	return rows.then((result) => [...result]);
}

function present<T>(value: T | undefined | null): T {
	assert.ok(value !== undefined && value !== null);

	return value;
}

test('HTTP identity snapshot preserves profile and security fields without retaining mutable directory records', async () => {
	const { app, database } = await isolatedApplication();

	await startIsolatedPostgresApplication(app, [database]);
	const verifiedAt = new Date('2026-01-02T03:04:05Z');

	let name = 'Profile Name';

	let email = 'profile@example.test';

	let nameReads = 0;

	let emailReads = 0;

	const user = {
		id: 7,
		get name() {
			assert.equal(++nameReads, 1, 'Profile name must be captured once before validation');

			return name;
		},
		set name(value: string) {
			name = value;
		},
		get email() {
			assert.equal(++emailReads, 1, 'Profile email must be captured once before validation');

			return email;
		},
		set email(value: string) {
			email = value;
		},
		role: 'member',
		isActive: true,
		authVersion: 3,
		tokenId: 11,
		abilities: ['notes:read'],
		emailVerifiedAt: verifiedAt,
		password: 'must-never-reach-business-context',
	};

	let authentications = 0;

	const http = createHttpPersistence(createPersistenceInvocation(app), {
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: () => ({
			authenticate: async () => {
				authentications++;

				return { status: 'authenticated', user, credentialSource: 'session' as const };
			},
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async () => ({ id: 1, slug: 'default' }),
		}),
	});

	try {
		const request = new Request('http://example.test/profile');

		const response = await http(
			request,
			openingRoute(async (_request, ports) => {
				user.name = 'Changed';
				user.email = 'changed@example.test';
				user.role = 'admin';
				user.authVersion = 99;
				user.abilities.push('*');
				verifiedAt.setUTCFullYear(2040);
				const snapshot = await ports.auth.requireUser(request);

				assert.deepEqual(snapshot, {
					id: 7,
					name: 'Profile Name',
					email: 'profile@example.test',
					role: 'member',
					isActive: true,
					authVersion: 3,
					tokenId: 11,
					abilities: ['notes:read'],
					emailVerifiedAt: '2026-01-02T03:04:05.000Z',
				});
				assert.equal(Object.isFrozen(snapshot), true);
				assert.equal(Object.isFrozen(snapshot.abilities), true);
				assert.equal('password' in snapshot, false);
				assert.equal(ports.established.auth.user, snapshot);
				assert.equal((await ports.auth.resolveWithSource(request)).credentialSource, 'session');

				return new Response('profile');
			}),
			memberRoute,
		);

		assert.equal(response.status, 200);
		assert.equal(await response.text(), 'profile');
		assert.equal(authentications, 1);
		assert.equal(nameReads, 1);
		assert.equal(emailReads, 1);
	} finally {
		await app.stop();
	}
});

async function compositionFixture(options: HttpPersistenceOptions, afterMetadata?: () => void) {
	const { app, database } = await isolatedApplication();

	await startIsolatedPostgresApplication(app, [database]);
	const envelopes: ExecutionEnvelope[] = [];

	const canonical = createPersistenceInvocation(app);

	const invoke: PersistenceInvocation = async (envelope, work) => {
		envelopes.push(envelope);
		const value = await canonical(envelope, work);

		if (envelope.metadata?.phase === 'metadata') {
			afterMetadata?.();
		}

		return value;
	};

	const container = new ServiceContainer();

	container.set(HTTP_PERSISTENCE_OPTIONS, {
		csrf: csrfOptionsFromEnvironment(process.env),
		...options,
	});
	const cache = new CacheRepository(new SimpleCache());

	const kernel = createHttpKernel({
		invoke,
		container,
		cache,
		storage: new StorageManager(createStorageDriver({ driver: 'local', rootDirectory: 'storage' })),
	});

	await app.run((scope) =>
		scope
			.resolve(DATABASE_SESSION_TOKEN)
			.execute({ text: 'CREATE TABLE composition_rows (id INTEGER)', params: [] }),
	);

	return {
		app,
		kernel,
		envelopes,
		rows: () =>
			app.run((scope) =>
				rowsOf(
					scope
						.resolve(DATABASE_SESSION_TOKEN)
						.execute<{ id: number }>({ text: 'SELECT id FROM composition_rows', params: [] }),
				),
			),
		close: async () => {
			assert.equal((await app.stop()).successful, true);
			await cache.close();
		},
	};
}

const noIdentityMetadata: HttpPersistenceOptions['metadata'] = () => ({
	authenticate: async () => ({ status: 'absent', user: null, credentialSource: null }),
	memberships: async () => [],
	workspaceAbilities: () => [],
	workspace: async () => null,
});

for (const mode of ['missing', 'rejected'] as const) {
	test(`HTTP SCIM ${mode} metadata denies business admission and SQL`, async () => {
		let metadataCalls = 0;

		let scimCalls = 0;

		let handlers = 0;

		const fixture = await compositionFixture({
			workspaces: false,
			production: false,
			allowWorkspaceDevHeaders: false,
			metadata: (ports) => {
				metadataCalls++;

				return noIdentityMetadata(ports);
			},
			...(mode === 'rejected'
				? {
						scim: async (
							_request: Request,
							database: import('#core/database/session').DatabaseSession,
						) => {
							scimCalls++;
							assert.equal((await database.execute({ text: 'SELECT 1', params: [] })).length, 1);

							return Response.json({ detail: 'SCIM proof rejected' }, { status: 401 });
						},
					}
				: {}),
		});

		try {
			const route = enterTransport(
				fixture.kernel.route(
					async (_request, ports) => {
						handlers++;
						await ports.database.execute({
							text: 'INSERT INTO composition_rows VALUES (1)',
							params: [],
						});

						return new Response('unexpected business');
					},
					{ scim: [] },
				),
			);

			const response = await route(new Request('http://example.test/scim/Users'));

			assert.equal(response.status, mode === 'missing' ? 500 : 401);

			if (mode === 'rejected') {
				assert.deepEqual(await response.json(), { detail: 'SCIM proof rejected' });
			}

			assert.equal(handlers, 0);
			assert.equal(metadataCalls, 0);
			assert.equal(scimCalls, mode === 'missing' ? 0 : 1);
			assert.deepEqual(
				fixture.envelopes.map((envelope) => envelope.metadata?.phase),
				['metadata'],
			);
			assert.deepEqual(await fixture.rows(), []);
		} finally {
			await fixture.close();
		}
	});
}

test('HTTP SCIM callback uses its selected session and a detached workspace snapshot with system actor', async () => {
	const workspace = { id: 3, slug: 'scim-three', metadata: { tags: ['original'] } };

	let callbacks = 0;

	let normalMetadata = 0;

	const fixture = await compositionFixture(
		{
			workspaces: true,
			production: false,
			allowWorkspaceDevHeaders: false,
			metadata: (ports) => {
				normalMetadata++;

				return noIdentityMetadata(ports);
			},
			scim: async (request, database) => {
				callbacks++;
				assert.equal(new URL(request.url).pathname, '/scim/Users');
				assert.equal(
					(await database.execute<{ value: number }>({ text: 'SELECT 7 AS value', params: [] }))[0]
						?.value,
					7,
				);

				return workspace;
			},
		},
		() => {
			workspace.id = 99;
			workspace.slug = 'mutated';
			workspace.metadata.tags.push('mutated');
		},
	);

	try {
		const response = await enterTransport(
			fixture.kernel.route(
				async (request, ports) => {
					assert.deepEqual(ports.established.workspace, {
						id: 3,
						slug: 'scim-three',
						metadata: { tags: ['original'] },
					});
					assert.equal(Object.isFrozen(ports.established.workspace), true);
					assert.equal(currentWorkspace(), ports.established.workspace);
					assert.equal(await ports.auth.user(request), null);
					assert.deepEqual(await ports.auth.resolveWithSource(request), {
						user: null,
						credentialSource: 'bearer',
					});
					await ports.database.execute({
						text: 'INSERT INTO composition_rows VALUES (3)',
						params: [],
					});

					return new Response('scim admitted');
				},
				{ scim: [] },
			),
		)(new Request('http://example.test/scim/Users'));

		assert.equal(response.status, 200);
		assert.equal(await response.text(), 'scim admitted');
		assert.equal(callbacks, 1);
		assert.equal(normalMetadata, 0);
		assert.deepEqual(
			fixture.envelopes.map((envelope) => ({
				phase: envelope.metadata?.phase,
				actor: envelope.actor,
				workspace: envelope.workspace,
			})),
			[
				{
					phase: 'metadata',
					actor: { kind: 'system', policy: 'http.identity-metadata' },
					workspace: undefined,
				},
				{
					phase: 'business',
					actor: { kind: 'system', policy: 'http.scim' },
					workspace: { id: 3 },
				},
			],
		);
		assert.deepEqual(await fixture.rows(), [{ id: 3 }]);
	} finally {
		await fixture.close();
	}
});

test('HTTP mismatched workspace lookup is denied before business invocation or SQL', async () => {
	let handlers = 0;

	let resolutions = 0;

	const fixture = await compositionFixture({
		workspaces: true,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: () => ({
			authenticate: async () => ({
				status: 'authenticated',
				user: { isActive: true, authVersion: 0, id: 1, role: 'member' },
				credentialSource: 'session',
			}),
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async (id) => {
				resolutions++;

				return { id: id + 1, slug: 'wrong' };
			},
		}),
	});

	try {
		const response = await enterTransport(
			fixture.kernel.route(
				async (_request, ports) => {
					handlers++;
					await ports.database.execute({
						text: 'INSERT INTO composition_rows VALUES (1)',
						params: [],
					});

					return new Response('unexpected');
				},
				{ auth: 'required' },
			),
		)(new Request('http://example.test/private'));

		assert.equal(response.status, 500);
		assert.equal(resolutions, 1);
		assert.equal(handlers, 0);
		assert.deepEqual(
			fixture.envelopes.map((envelope) => envelope.metadata?.phase),
			['metadata'],
		);
		assert.deepEqual(await fixture.rows(), []);
	} finally {
		await fixture.close();
	}
});

test('identity routes cannot select workspace policy or submit its business SQL', async () => {
	let attempted = 0;

	let admitted = 0;

	let policyDenial: unknown;

	const fixture = await compositionFixture({
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: noIdentityMetadata,
	});

	try {
		const response = await enterTransport(
			fixture.kernel.route(
				async (_request, ports) => {
					attempted++;
					try {
						return await ports.policy.run(
							ports.database,
							{ kind: 'workspace', workspaceId: 1 },
							async (child) => {
								admitted++;
								await child.execute({
									text: 'INSERT INTO composition_rows VALUES (1)',
									params: [],
								});

								return new Response('unexpected');
							},
						);
					} catch (error) {
						policyDenial = error;
						throw error;
					}
				},
				{ surface: 'web', identity: true },
			),
		)(new Request('http://example.test/identity'));

		assert.equal(response.status, 500);
		assert.equal(attempted, 1);
		assert.equal(admitted, 0);
		assert.ok(policyDenial instanceof Error);
		assert.equal(
			policyDenial.message,
			'Identity routes allow only the declared identifier database policy.',
		);
		assert.equal(fixture.envelopes.at(-1)?.metadata?.phase, 'identity-operation');
		assert.deepEqual(await fixture.rows(), []);
	} finally {
		await fixture.close();
	}
});

test('established auth user and membership snapshots restore through nested and competing HTTP requests', async () => {
	const { establishedAuthReader } = await import('#core/auth/authReader');

	const { currentWorkspaceRole } = await import('#core/auth/membershipContext');

	const { bounded, deferred } = await import('../fixtures/applicationOwnershipSupport');

	const entered = deferred();

	let outerEntered = 0;

	let authentications = 0;

	const fixture = await compositionFixture({
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: () => ({
			authenticate: async (request) => {
				authentications++;

				return {
					status: 'authenticated',
					user: {
						isActive: true,
						authVersion: 0,
						id: Number(new URL(request.url).searchParams.get('id')),
						role: 'member',
					},
					credentialSource: 'session',
				};
			},
			memberships: async (user) => [{ workspace_id: user.id * 10, role: 'member' }],
			workspaceAbilities: () => [],
			workspace: async () => null,
		}),
	});

	let route: (request: Request) => Response | Promise<Response>;

	route = enterTransport(
		fixture.kernel.route(
			async (request, ports) => {
				const snapshot = ports.established.auth.user;

				assert.ok(snapshot);
				const id = Number(snapshot.id);

				const assertOwned = async () => {
					assert.equal(await establishedAuthReader.user(), snapshot);
					assert.equal(await ports.auth.user(request), snapshot);
					assert.equal(currentWorkspaceRole(id * 10), 'member');
					await assert.rejects(ports.auth.user(new Request(request.url)), /scope mismatch/);
				};

				await assertOwned();

				if (id < 10) {
					if (++outerEntered === 2) {
						entered.resolve();
					}

					await entered.promise;
					await assertOwned();
					const nested = await route(new Request(`http://example.test/identity?id=${id + 10}`));

					assert.equal(nested.status, 200);
					await nested.text();
					await assertOwned();
				}

				await ports.database.execute({
					text: 'INSERT INTO composition_rows VALUES ($1)',
					params: [id],
				});

				return new Response(`identity-${id}`);
			},
			{ auth: 'required' },
		),
	);
	try {
		await assert.rejects(establishedAuthReader.user(), /scope mismatch/);
		const responses = await bounded(
			Promise.all([
				route(new Request('http://example.test/identity?id=1')),
				route(new Request('http://example.test/identity?id=2')),
			]),
		);

		assert.deepEqual(await Promise.all(responses.map((response) => response.text())), [
			'identity-1',
			'identity-2',
		]);
		assert.equal(authentications, 4);
		assert.deepEqual(
			(await fixture.rows()).map((row) => row.id).sort((a, b) => Number(a) - Number(b)),
			[1, 2, 11, 12],
		);
		await assert.rejects(establishedAuthReader.user(), /scope mismatch/);
		assert.equal(currentWorkspaceRole(10), null);
	} finally {
		entered.resolve();
		await fixture.close();
	}
});

test('a failing membership lookup refuses the request before its handler', async () => {
	let handled = 0;

	const fixture = await compositionFixture({
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: () => ({
			authenticate: async () => ({
				status: 'authenticated',
				user: { isActive: true, authVersion: 0, id: 1, role: 'member' },
				credentialSource: 'session',
			}),
			memberships: async () => {
				throw new Error('membership store unavailable');
			},
			workspaceAbilities: () => [],
			workspace: async () => null,
		}),
	});

	const route = enterTransport(
		fixture.kernel.route(
			async () => {
				handled++;

				return new Response('handled');
			},
			{ auth: 'required' },
		),
	);

	try {
		const response = await route(
			new Request('http://example.test/identity', { headers: { accept: 'application/json' } }),
		);

		assert.equal(response.status, 500);
		assert.equal((await response.text()).includes('membership store'), false);
		assert.equal(handled, 0);
	} finally {
		await fixture.close();
	}
});

test('owned HTTP business admission carries detached principal claims and never elevates a guest', async () => {
	const { app, database } = await isolatedApplication();

	await startIsolatedPostgresApplication(app, [database]);
	const envelopes: ExecutionEnvelope[] = [];

	const canonical = createPersistenceInvocation(app);

	const invoke: PersistenceInvocation = (envelope, work) => {
		envelopes.push(envelope);

		return canonical(envelope, work);
	};

	let user: {
		id: number;
		role: string;
		isActive: boolean;
		authVersion: number;
		abilities: string[];
		password: string;
	} | null = {
		id: 83,
		role: 'member',
		isActive: true,
		authVersion: 0,
		abilities: ['notes:read'],
		password: 'private-directory-secret',
	};

	let authentications = 0;

	const container = new ServiceContainer();

	container.set(HTTP_PERSISTENCE_OPTIONS, {
		csrf: csrfOptionsFromEnvironment(process.env),
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: () => ({
			authenticate: async () => {
				authentications++;

				return user
					? { status: 'authenticated', user, credentialSource: 'session' }
					: { status: 'absent', user: null, credentialSource: null };
			},
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async () => null,
		}),
	} satisfies HttpPersistenceOptions);
	const kernel = createHttpKernel({
		invoke,
		container,
		cache: new CacheRepository(new SimpleCache(60_000, 20)),
		storage: new StorageManager(createStorageDriver({ driver: 'local', rootDirectory: 'storage' })),
	});

	const route = enterTransport(
		kernel.route(
			async (request, ports) => {
				const actor = present(envelopes.at(-1)).actor;

				assert.deepEqual(ports.established.workspace, DEFAULT_WORKSPACE);
				assert.notEqual(ports.established.workspace, DEFAULT_WORKSPACE);
				assert.equal(currentWorkspace(), ports.established.workspace);
				// An execution without workspaces must not stamp its display default onto durable events.
				assert.equal(present(envelopes.at(-1)).workspace, undefined);

				if (user) {
					assert.deepEqual(actor, {
						kind: 'principal',
						claims: {
							id: 83,
							role: 'member',
							isActive: true,
							authVersion: 0,
							abilities: ['notes:read'],
						},
					});
					assert.equal(actor?.kind, 'principal');

					if (actor?.kind === 'principal') {
						assert.equal(Object.hasOwn(actor.claims, 'password'), false);
						assert.notEqual(actor.claims.abilities, user.abilities);
					}

					user.role = 'admin';
					user.abilities.push('*');
					assert.equal((await ports.auth.requireUser(request)).role, 'member');
					assert.deepEqual(ports.established.auth.user?.abilities, ['notes:read']);
				} else {
					assert.equal(actor, undefined);
					assert.equal(ports.established.auth.user, null);
					await assert.rejects(ports.auth.requireUser(request));
					await assert.rejects(
						ports.policy.run(
							ports.database,
							{ kind: 'identifier', identifier: 'forbidden@example.test' },
							() => {
								throw new Error('Guest identifier policy must never be admitted');
							},
						),
						/Business routes allow only their established workspace database policy/,
					);
				}

				assert.deepEqual(
					await rowsOf(ports.database.execute({ text: 'SELECT 83 AS value', params: [] })),
					[{ value: 83 }],
				);

				return new Response(user ? 'principal' : 'guest');
			},
			{ surface: 'api' },
		),
	);

	try {
		assert.equal(
			await (await route(new Request('http://example.test/principal'))).text(),
			'principal',
		);
		user = null;
		assert.equal(await (await route(new Request('http://example.test/guest'))).text(), 'guest');
		assert.equal(authentications, 2);
		assert.deepEqual(
			envelopes.map((envelope) => ({
				phase: envelope.metadata?.phase,
				actor: envelope.actor?.kind,
			})),
			[
				{ phase: 'metadata', actor: 'system' },
				{ phase: 'business', actor: 'principal' },
				{ phase: 'metadata', actor: 'system' },
				{ phase: 'business', actor: undefined },
			],
		);
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});

import { DEFAULT_WORKSPACE } from '#core/workspace/requestWorkspace';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { csrfOptionsFromEnvironment } from '../helpers/csrf';
import { enterTransport } from '../helpers/enterTransport';
import { openingRoute } from '../helpers/openingRoute';

test('malformed public SCIM metadata never admits business work or substitutes a default workspace', async () => {
	const invalid: unknown[] = [
		null,
		undefined,
		false,
		'workspace',
		1,
		[],
		{ id: 0, slug: 'zero' },
		{ id: -1, slug: 'negative' },
		{ id: 1.5, slug: 'fraction' },
		{ id: Number.MAX_SAFE_INTEGER + 1, slug: 'unsafe' },
		{ id: NaN, slug: 'nan' },
		{ id: '1', slug: 'string' },
		{ slug: 'missing-id' },
		{ id: 1 },
		{ id: 1, slug: null },
		{ id: 1, slug: 7 },
	];

	let returned: unknown;

	let scimCalls = 0;

	let normalMetadata = 0;

	let handlers = 0;

	const fixture = await compositionFixture({
		workspaces: true,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: (ports) => {
			normalMetadata++;

			return noIdentityMetadata(ports);
		},
		scim: async () => {
			scimCalls++;

			return returned as never;
		},
	});

	const route = enterTransport(
		fixture.kernel.route(
			async (_request, ports) => {
				handlers++;
				await ports.database.execute({
					text: 'INSERT INTO composition_rows VALUES (999)',
					params: [],
				});

				return new Response('Malformed workspace admitted', { status: 200 });
			},
			{ scim: [] },
		),
	);

	try {
		for (const [index, value] of invalid.entries()) {
			returned = value;
			const before = fixture.envelopes.length;

			const response = await route(new Request(`http://example.test/scim/Users?case=${index}`));

			assert.equal(response.status, 500);
			assert.equal(
				scimCalls,
				index + 1,
				'SCIM authenticates exactly once per rejected metadata result',
			);
			assert.equal(normalMetadata, 0);
			assert.equal(handlers, 0);
			assert.deepEqual(
				fixture.envelopes
					.slice(before)
					.map((envelope) => ({ phase: envelope.metadata?.phase, workspace: envelope.workspace })),
				[{ phase: 'metadata', workspace: undefined }],
				'No business envelope means no business policy, SQL or handler admission',
			);
			assert.deepEqual(await fixture.rows(), []);
			assert.equal(currentWorkspace(), null);
		}
	} finally {
		await fixture.close();
	}
});

test('ordinary selected workspace snapshots validate before equality and retain detached opaque extensions', async () => {
	let idReads = 0;

	let slugReads = 0;

	let resolutions = 0;

	let authentications = 0;

	const extension = {
		arbitraryPlan: 'custom',
		tags: ['original'],
		at: new Date('2026-01-01T00:00:00Z'),
		values: new Map([['key', 'value']]),
	};

	const workspace = {
		get id() {
			idReads++;

			return idReads === 1 ? 1 : 77;
		},
		get slug() {
			slugReads++;

			return '';
		},
		plan: 'application-defined',
		region: 42,
		metadata: extension,
	};

	const fixture = await compositionFixture(
		{
			workspaces: true,
			production: false,
			allowWorkspaceDevHeaders: false,
			metadata: () => ({
				authenticate: async () => {
					authentications++;

					return {
						status: 'authenticated',
						user: { isActive: true, authVersion: 0, id: 7, role: 'member' },
						credentialSource: 'session',
					};
				},
				memberships: async () => [{ workspace_id: 1, role: 'member' as const }],
				workspaceAbilities: () => [],
				workspace: async () => {
					resolutions++;

					return workspace;
				},
			}),
		},
		() => {
			extension.tags.push('mutated');
			extension.at.setUTCFullYear(2040);
			extension.values.set('key', 'mutated');
		},
	);

	try {
		const response = await enterTransport(
			fixture.kernel.route(
				async (_request, ports) => {
					assert.equal(ports.established.workspace.id, 1);
					assert.equal(ports.established.workspace.slug, '', 'String slug need not be nonempty');
					assert.equal(
						'plan' in ports.established.workspace,
						false,
						'Only declared fields are kept',
					);
					assert.equal('region' in ports.established.workspace, false);
					assert.deepEqual(ports.established.workspace.metadata, {
						arbitraryPlan: 'custom',
						tags: ['original'],
						at: new Date('2026-01-01T00:00:00Z'),
						values: new Map([['key', 'value']]),
					});
					assert.notEqual(ports.established.workspace.metadata, extension);
					assert.equal(Object.isFrozen(ports.established.workspace), true);
					assert.equal(currentWorkspace(), ports.established.workspace);
					await ports.database.execute({
						text: 'INSERT INTO composition_rows VALUES (1)',
						params: [],
					});

					return new Response('snapshot');
				},
				{ surface: 'api' },
			),
		)(new Request('http://example.test/member'));

		assert.equal(response.status, 200);
		assert.deepEqual(
			{ idReads, slugReads, resolutions, authentications },
			{ idReads: 1, slugReads: 1, resolutions: 1, authentications: 1 },
		);
		assert.deepEqual(fixture.envelopes.at(-1)?.workspace, { id: 1 });
		assert.equal(fixture.envelopes.at(-1)?.actor?.kind, 'principal');
		assert.deepEqual(await fixture.rows(), [{ id: 1 }]);
		assert.equal(currentWorkspace(), null);
	} finally {
		await fixture.close();
	}
});

test('ordinary metadata preserves missing-workspace refusal and rejects malformed selected workspace shape', async () => {
	let returned: unknown;

	let resolutions = 0;

	let handlers = 0;

	const fixture = await compositionFixture({
		workspaces: true,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: () => ({
			authenticate: async () => ({
				status: 'authenticated',
				user: { isActive: true, authVersion: 0, id: 7, role: 'member' },
				credentialSource: 'session',
			}),
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async () => {
				resolutions++;

				return returned as never;
			},
		}),
	});

	const route = enterTransport(
		fixture.kernel.route(
			async () => {
				handlers++;

				return new Response('Unexpected workspace');
			},
			{ surface: 'api' },
		),
	);

	try {
		for (const [index, value] of [null, undefined, { id: 1, slug: 7 }].entries()) {
			returned = value;
			const before = fixture.envelopes.length;

			const response = await route(new Request('http://example.test/member'));

			assert.equal(response.status, value === null ? 403 : 500);
			assert.equal(resolutions, index + 1);
			assert.equal(handlers, 0);
			assert.deepEqual(
				fixture.envelopes.slice(before).map((envelope) => envelope.metadata?.phase),
				['metadata'],
			);
			assert.deepEqual(await fixture.rows(), []);
		}
	} finally {
		await fixture.close();
	}
});

test('HTTP metadata rejects invalid and malformed auth outcomes before entering business scope', async () => {
	const outcomes: unknown[] = [
		{ status: 'invalid', user: null, credentialSource: 'bearer' },
		{ status: 'absent', user: { id: 1, role: 'admin' }, credentialSource: null },
		{ status: 'authenticated', user: null, credentialSource: 'session' },
		{ status: 'unknown', user: { id: 1 }, credentialSource: 'session' },
		...[undefined, null, false, 0, ''].map((error) => ({
			status: 'error',
			user: null,
			credentialSource: 'bearer',
			error,
		})),
	];

	for (const outcome of outcomes) {
		let memberships = 0,
			handled = 0;

		const fixture = await compositionFixture({
			workspaces: false,
			production: false,
			allowWorkspaceDevHeaders: false,
			metadata: () => ({
				authenticate: async () => outcome as import('#core/auth/guard').AuthOutcome,
				memberships: async () => {
					memberships++;

					return [];
				},
				workspaceAbilities: () => [],
				workspace: async () => null,
			}),
		});

		try {
			const response = await enterTransport(
				fixture.kernel.route(
					async () => {
						handled++;

						return new Response('unexpected');
					},
					{ auth: 'required' },
				),
			)(new Request('http://example.test/private'));

			assert.equal(
				response.status,
				(outcome as { status: string }).status === 'invalid' ? 401 : 500,
			);
			assert.equal(memberships, 0);
			assert.equal(handled, 0);
			assert.equal(
				fixture.envelopes.filter((envelope) => envelope.actor?.kind === 'principal').length,
				0,
			);
		} finally {
			await fixture.close();
		}
	}
});

test('invalid owned session cookies expire on denial without admitting or downgrading the request', async () => {
	let handled = 0;

	let memberships = 0;

	const cookie = {
		name: 'owner_a_session',
		expiredHeader: 'owner_a_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
	};

	const fixture = await compositionFixture({
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
		invalidSessionCookie: cookie,
		metadata: () => ({
			authenticate: async (request) =>
				request.headers.has('cookie')
					? { status: 'invalid', user: null, credentialSource: 'session' }
					: { status: 'absent', user: null, credentialSource: null },
			memberships: async () => {
				memberships++;

				return [];
			},
			workspaceAbilities: () => [],
			workspace: async () => null,
		}),
	});

	// Ownership includes this declaration: mutating caller config cannot redirect cleanup.
	cookie.name = 'owner_b_session';
	cookie.expiredHeader = 'owner_b_session=; Max-Age=0';
	const handler = enterTransport(
		fixture.kernel.route(async () => {
			handled++;

			return new Response('guest login page');
		}),
	);

	try {
		const response = await handler(
			new Request('http://example.test/auth/csrf', {
				headers: { cookie: 'owner_a_session=revoked' },
			}),
		);

		assert.equal(response.status, 401);
		assert.equal(
			response.headers.get('set-cookie'),
			'owner_a_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
		);
		assert.equal(handled, 0, 'The rejected request cannot execute even an anonymous handler');
		assert.equal(memberships, 0);
		assert.equal(fixture.envelopes.filter((e) => e.metadata?.phase === 'business').length, 0);
		assert.equal(fixture.envelopes.filter((e) => e.actor?.kind === 'principal').length, 0);
		const clean = await handler(new Request('http://example.test/auth/csrf'));

		assert.equal(
			clean.status,
			200,
			'A new request after cookie expiration may begin ordinary guest login',
		);
		assert.equal(
			clean.headers.getSetCookie().some((value) => value.startsWith('owner_a_session=')),
			false,
		);
		assert.equal(handled, 1);
	} finally {
		await fixture.close();
	}
});

for (const scenario of [
	{
		name: 'forged bearer alongside a valid session',
		outcome: { status: 'invalid', user: null, credentialSource: 'bearer' },
		cookie: 'owner_session=valid',
		status: 401,
	},
	{
		name: "invalid different owner's session",
		outcome: { status: 'invalid', user: null, credentialSource: 'session' },
		cookie: 'other_session=revoked',
		status: 401,
	},
	{
		name: 'session lookup operational error',
		outcome: {
			status: 'error',
			user: null,
			credentialSource: 'session',
			error: new Error('fixture lookup failed'),
		},
		cookie: 'owner_session=valid',
		status: 500,
	},
	{
		name: 'session lookup without a free connection',
		outcome: {
			status: 'error',
			user: null,
			credentialSource: 'session',
			error: { code: 'ERR_POSTGRES_POOL_TIMEOUT' },
		},
		cookie: 'owner_session=valid',
		status: 503,
	},
	{
		name: 'valid session with business authorization denial',
		outcome: {
			status: 'authenticated',
			user: { id: 1, role: 'member', isActive: true, authVersion: 0 },
			credentialSource: 'session',
		},
		cookie: 'owner_session=valid',
		status: 401,
	},
] as const) {
	test(`session cleanup does not erase credentials for ${scenario.name}`, async () => {
		let handled = 0;

		const fixture = await compositionFixture({
			workspaces: false,
			production: false,
			allowWorkspaceDevHeaders: false,
			invalidSessionCookie: {
				name: 'owner_session',
				expiredHeader: 'owner_session=; Path=/; Max-Age=0',
			},
			metadata: () => ({
				authenticate: async () => scenario.outcome,
				memberships: async () => [],
				workspaceAbilities: () => [],
				workspace: async () => null,
			}),
		});

		try {
			const response = await enterTransport(
				fixture.kernel.route(async () => {
					handled++;

					return new Response('denied', { status: 401 });
				}),
			)(
				new Request('http://example.test/private', {
					headers: { cookie: scenario.cookie, authorization: 'Bearer forged' },
				}),
			);

			assert.equal(response.status, scenario.status);
			assert.equal(response.headers.get('retry-after'), scenario.status === 503 ? '1' : null);
			assert.equal(
				response.headers.getSetCookie().some((value) => value.startsWith('owner_session=')),
				false,
			);
			assert.equal(handled, scenario.outcome.status === 'authenticated' ? 1 : 0);
		} finally {
			await fixture.close();
		}
	});
}
