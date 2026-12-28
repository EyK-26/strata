import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { defineRoutes, get, resource } from '#bootstrap/routes';
import { Policy } from '#core/auth/policy';
import { service, valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';

import {
	accountsOf,
	bootApplication,
	buildApplication,
	defineApplication,
	findApplicationRoot,
} from '../../../src/bootstrap/application';
import { NO_AUTH } from '../../../src/bootstrap/application/accountServices';
import type { ApplicationTenants } from '../../../src/bootstrap/application/definition';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import { User } from '../../helpers/definedUser';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

const environment = {
	APP_ENV: 'local',
	APP_DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/define',
	SESSION_SECRET: 's'.repeat(48),
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
};

const auth = defineAuth({ model: User, guards: ['api'] });

const repository = resolve(import.meta.dir, '../../..');

let root = '';

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-define-'));
	await mkdir(join(root, 'src/providers'), { recursive: true });
	await writeSourceTsconfig(join(root, 'tsconfig.json'));
	await writeFile(
		join(root, 'src/providers/Slow.ts'),
		`import { service } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
export default service(createServiceToken<object>('test.slow'), {
	create: () => { throw new Error('a service was constructed'); },
});
`,
	);
	await writeFile(
		join(root, 'src/app.ts'),
		`import { defineApplication } from ${JSON.stringify(join(repository, 'src/bootstrap/application/definition.ts'))};
import { defineAuth } from ${JSON.stringify(join(repository, 'src/bootstrap/auth/accounts.ts'))};
import { User } from ${JSON.stringify(join(repository, 'tests/helpers/definedUser.ts'))};
export default defineApplication({
	name: 'entry',
	auth: defineAuth({ model: User, guards: ['api'] }),
});
`,
	);
});

afterAll(() => rm(root, { recursive: true, force: true }));

test('a definition is checked, copied and frozen', () => {
	const input = { name: 'shop', auth };

	const app = defineApplication(input);

	expect(app).not.toBe(input);
	expect(Object.isFrozen(app)).toBe(true);
	expect(() => defineApplication({ name: 'Shop', auth })).toThrow('"name" must be lower-case');
	expect(() => defineApplication({ name: '1shop', auth })).toThrow('"name" must be lower-case');
	expect(() => defineApplication({ name: 'shop', auth, frontend: 'vue' as never })).toThrow(
		'"frontend" is "react" or left out.',
	);
	expect(() => defineApplication({ name: 'shop', auth, tenancy: 'none' as never })).toThrow(
		'"tenancy" is "rls" or left out.',
	);
});

test('a boot failure that quotes a secret leaves without it', async () => {
	const failing = defineApplication({
		name: 'shop',
		auth,
		register: {
			providers: [
				service(createServiceToken<object>('test.signer'), {
					create: () => {
						throw new Error(`cannot sign with ${environment.SESSION_SECRET}`);
					},
				}),
			],
		},
	});

	const composed = await buildApplication(failing, { root });

	const failure = await composed
		.boot({ mode: 'command', environment })
		.catch((error: unknown) => error);

	expect(Bun.inspect(failure)).toContain('cannot sign with [redacted]');
	expect(Bun.inspect(failure)).not.toContain(environment.SESSION_SECRET);
});

test('a job of the application cannot take the name of a framework job', async () => {
	const app = defineApplication({
		name: 'shop',
		auth,
		register: { jobs: [{ name: 'cache.invalidate-tags', create: () => null as never }] },
	});

	const composed = await buildApplication(app, { root });

	await expect(composed.inspectRoutes(environment)).rejects.toThrow('in the framework and');
});

test('only a definition can be composed, and its accounts are composed once', async () => {
	await expect(buildApplication({ name: 'shop', auth }, { root })).rejects.toThrow(
		'Expected the value of defineApplication().',
	);

	const app = defineApplication({ name: 'shop', auth });

	expect(await buildApplication(app, { root })).toBe(await buildApplication(app, { root }));
	expect(accountsOf(app).accounts).toBe(accountsOf(app).accounts);
	expect(accountsOf(app).accountServices).toBeDefined();
});

test('without a root, src/app.ts above the working directory must export the definition', async () => {
	const previous = process.cwd();

	await mkdir(join(root, 'src/nested'), { recursive: true });
	const other = defineApplication({ name: 'other', auth });

	try {
		process.chdir(join(root, 'src/nested'));
		expect(findApplicationRoot(process.cwd())).toBe(process.cwd().replace('/src/nested', ''));
		await expect(buildApplication(other)).rejects.toThrow('Pass "root"');
		await expect(bootApplication(other)).rejects.toThrow('Pass "root"');

		const { default: entry } = await import(join(root, 'src/app.ts'));

		expect((await buildApplication(entry)).root).toBe(findApplicationRoot(process.cwd()) as string);
	} finally {
		process.chdir(previous);
	}

	expect(findApplicationRoot(tmpdir())).toBeUndefined();
});

test('describing the routes constructs no controller and no application service', async () => {
	let constructed = 0;

	class ProductController {
		constructor() {
			constructed++;
		}

		index() {
			return new Response();
		}
	}

	const describe = async (method: string) => {
		const app = defineApplication({
			name: 'shop',
			auth,
			routes: {
				api: defineRoutes({
					products: get('/products', [ProductController, method as 'index'], {
						auth: 'required',
					}),
				}),
			},
		});

		return (await buildApplication(app, { root })).inspectRoutes(environment);
	};

	const { inventory } = await describe('index');

	expect(inventory.map((route) => route.path)).toContain('/api/v1/products');
	expect(constructed).toBe(0);
	await expect(describe('missing')).rejects.toThrow(
		'ProductController has no method "missing". Write it as a method of the class, not a field.',
	);
});

test('a definition passes its hosts, logging, cache and metrics on to the boot', async () => {
	const warnings = spyOn(console, 'warn').mockImplementation(() => {});

	const app = defineApplication({
		name: 'shop',
		auth,
		metrics: {},
		cache: { tenantScoped: false, invalidateOnModelWrite: false },
		tenants: { publicHost: async () => 1 },
		logging: { authEvents: { info: () => {}, warn: () => {} } },
	});

	try {
		const composed = await buildApplication(app, { root });

		expect(() => composed.checkEnvironment(environment)).not.toThrow();
		expect((await composed.inspectRoutes(environment)).inventory.map((r) => r.path)).toContain(
			'/metrics',
		);
	} finally {
		warnings.mockRestore();
	}
});

test('the throttles of a definition are checked, frozen and name the throttles of routes', async () => {
	const api = defineRoutes({
		exports: get('/exports', () => Response.json({}), { throttle: 'exports' }),
	});

	expect(() =>
		defineApplication({
			name: 'shop',
			throttles: { register: { maxAttempts: 1, decaySeconds: 1 } },
		}),
	).toThrow('The "register" throttle is built in and cannot be redefined.');

	const limit = { maxAttempts: 1, decaySeconds: 1 };

	expect(() =>
		defineApplication({
			name: 'shop',
			throttles: { uploads: { ...limit, quota: () => 1 } as typeof limit },
		}),
	).toThrow('Throttle "uploads" takes only maxAttempts and decaySeconds.');

	for (const throttles of [false, null, '']) {
		expect(() => defineApplication({ name: 'shop', throttles: throttles as never })).toThrow(
			'"throttles" must be an object of limits.',
		);
	}

	const declared = defineApplication({
		name: 'shop',
		routes: { api },
		throttles: { exports: { maxAttempts: 2, decaySeconds: 60 } },
	});

	expect(Object.isFrozen(declared.throttles?.exports)).toBe(true);

	const composed = await buildApplication(declared, { root });

	await expect(composed.inspectRoutes(environment)).resolves.toBeDefined();

	const undeclared = await buildApplication(defineApplication({ name: 'shop', routes: { api } }), {
		root,
	});

	await expect(undeclared.inspectRoutes(environment)).rejects.toThrow(
		'Unknown route throttle "exports". Declare it in the throttles of defineApplication.',
	);
});

test('row-level security needs accounts', () => {
	expect(() => defineApplication({ name: 'shop', tenancy: 'rls' })).toThrow(
		'"tenancy" needs "auth".',
	);
});

test('without auth, a route that asks for sign-in refuses the boot', async () => {
	class Things {
		index() {
			return new Response();
		}
	}

	const inspect = async (
		api: Parameters<typeof defineRoutes>[0],
		policies: (new () => Policy)[] = [],
	) => {
		const app = defineApplication({
			name: 'shop',
			routes: { api: defineRoutes(api) },
			register: { policies },
		});

		return (await buildApplication(app, { root })).inspectRoutes(environment);
	};

	const open = await inspect({ things: get('/things', [Things, 'index']) });

	expect(open.inventory.map((route) => route.path)).toContain('/api/v1/things');

	for (const options of [
		{ auth: 'required' },
		{ auth: 'guest' },
		{ auth: 'verified' },
		{ auth: 'account' },
		{ ability: 'things:read' },
		{ tokenAbility: 'things:read' },
		{ token: 'identity' },
		{ admin: true },
		{ passwordConfirm: true },
	] as const) {
		await expect(
			inspect({ things: get('/things', [Things, 'index'], options as never) }),
		).rejects.toThrow('Route GET /api/v1/things requires sign-in but the application has no auth.');
	}

	class Thing extends User {}

	class ThingPolicy extends Policy {
		static readonly resource = 'things';

		override viewAny() {
			return true;
		}
	}

	const things = resource('/things', Things, { model: Thing, only: ['index'] });

	await expect(inspect({ things }, [ThingPolicy])).rejects.toThrow(
		'resource() actions always require sign-in',
	);
});

test('without auth, production asks for no session, CSRF or token secret', async () => {
	const production = {
		APP_ENV: 'production',
		APP_URL: 'https://shop.example.test',
		APP_DATABASE_URL: 'postgresql://runtime:secret@db.internal/define',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		STORAGE_DRIVER: 'local',
		MAIL_DRIVER: 'log',
		MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
	};

	const warnings = spyOn(console, 'warn').mockImplementation(() => {});

	try {
		const api = await buildApplication(defineApplication({ name: 'shop' }), { root });

		expect(() => api.checkEnvironment(production)).not.toThrow();
		expect(() => api.checkEnvironment({ ...production, AUTH_DEV_HEADERS: 'true' })).toThrow(
			'AUTH_DEV_HEADERS=false',
		);

		const signedIn = await buildApplication(defineApplication({ name: 'shop', auth }), { root });

		expect(() => signedIn.checkEnvironment(production)).toThrow('TOKEN_HASH_PEPPER');
	} finally {
		warnings.mockRestore();
	}
});

test('describing an application calls no mail or storage factory', async () => {
	const app = defineApplication({
		name: 'described',
		mail: () => {
			throw new Error('a mail transport was built');
		},
		storage: () => {
			throw new Error('a storage disk was built');
		},
		register: {
			models: [],
			policies: [],
			listeners: [],
			providers: [],
			jobs: [],
			modules: [],
			schedule: () => {},
		},
	});

	const application = await buildApplication(app, { root });

	await expect(application.inspectRoutes(environment)).resolves.toBeDefined();
});

test('an application without pages has no web routes', () => {
	const web = defineRoutes({ home: get('/', () => ({})) });

	expect(() => defineApplication({ name: 'shop', routes: { web } })).toThrow(
		'"routes.web" holds pages, so it needs "frontend: \'react\'"',
	);
	expect(() =>
		defineApplication({ name: 'shop', routes: { web: defineRoutes({}) } }),
	).not.toThrow();
	expect(() =>
		defineApplication({ name: 'shop', frontend: 'react', routes: { web } }),
	).not.toThrow();
});

test.each([
	[{}, 'react', 'FRONTEND_MODE="react" does not match the application\'s frontend "api".'],
	[
		{ frontend: 'react' },
		'api',
		'FRONTEND_MODE="api" does not match the application\'s frontend "react".',
	],
] as const)('a FRONTEND_MODE that contradicts %j is refused', async (choice, mode, message) => {
	const app = defineApplication({
		name: 'contradicted',
		...choice,
		register: {
			models: [],
			policies: [],
			listeners: [],
			providers: [],
			jobs: [],
			modules: [],
			schedule: () => {},
		},
	});

	await expect(
		bootApplication(app, { root, environment: { ...environment, FRONTEND_MODE: mode } }),
	).rejects.toThrow(message);
});

test('an application without auth has no accounts, and its visitors stay anonymous', async () => {
	const app = defineApplication({ name: 'public' });

	expect(() => accountsOf(app)).toThrow('This application has no auth, so it has no accounts.');

	const services = NO_AUTH.create({ environment: {} } as never);

	const metadata = services.metadata({} as never);

	expect(await metadata.authenticate({} as never)).toMatchObject({ status: 'absent' });
	expect(await metadata.memberships({} as never)).toEqual([]);
	expect(await metadata.tenant({} as never)).toBeNull();
	expect(metadata.workspaceAbilities('owner')).toEqual([]);
});

test('inspection describes a value service without replacing it', async () => {
	const app = defineApplication({
		name: 'valued',
		auth,
		register: { providers: [valueService(createServiceToken<number>('test.value'), 1)] },
	});

	const { inventory } = await (await buildApplication(app, { root })).inspectRoutes(environment);

	expect(inventory.length).toBeGreaterThan(0);
});

test.each<[string, ApplicationTenants]>([
	['subdomains', { subdomains: true }],
	['resolve', { resolve: async () => null }],
])('tenants.%s is about workspaces, so it needs tenancy', (name, tenants) => {
	expect(() => defineApplication({ name: 'shop', tenancy: 'rls', auth, tenants })).not.toThrow();
	expect(() => defineApplication({ name: 'shop', auth, tenants })).toThrow(
		`"tenants.${name}" needs "tenancy: 'rls'"`,
	);
});

test('the language of a definition is a tag or a function', () => {
	expect(() => defineApplication({ name: 'shop', language: 'de' })).not.toThrow();
	expect(() => defineApplication({ name: 'shop', language: () => undefined })).not.toThrow();
	expect(() => defineApplication({ name: 'shop', language: ['de'] as never })).toThrow(
		'"language" must be a language tag or a function.',
	);
});
