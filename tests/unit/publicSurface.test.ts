/**
 * The public API of Strata, path by path. A name reaches applications only by being listed here
 * and in the file of its path, so both change on purpose.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGE = join(import.meta.dir, '../../packages/strata-framework');

const SURFACE: Record<string, { values: string; types: string }> = {
	application: {
		values: 'bootApplication defineApplication serveApplication',
		types:
			'ApplicationDefinition AppModule BillingSubscription BootstrappedApp ModuleServices NamedCommand SeedContext',
	},
	auth: {
		values:
			'activeWorkspaceMember currentAuthUser defineAuth isGlobalAdmin isWorkspaceAdmin Policy recordPolicy resourceAbilities routePolicy',
		types: 'AuthUser RecordPolicyContext',
	},
	config: {
		values: 'defineEnvSchema defineFeatures resolveEnv',
		types: '',
	},
	database: {
		values: 'DB defineMigration defineTable',
		types: 'Database TransactionSession',
	},
	errors: {
		values:
			'BadRequestError ConflictError ForbiddenError HttpError NotFoundError PayloadTooLargeError PersistenceError PreconditionFailedError RecordNotFoundError UnauthorizedError UnprocessableEntityError ValidationError',
		types: '',
	},
	http: {
		values:
			'currentRequestMeta defineJsonResource hasValidSignature httpClient jsonResponse privateJsonResponse safeFetch serializeDate temporarySignedUrl verifyWebhookSignature',
		types: 'Middleware',
	},
	listeners: {
		values: 'defineDurableListener defineEventListener defineModelListener defineObserver',
		types: '',
	},
	logging: {
		values: 'appLogger writeAuditEvent',
		types: '',
	},
	mail: {
		values: 'buildMarkdownMailMessage Notification',
		types: 'MailDriver MailMessage NotificationChannel',
	},
	migrations: {
		values:
			'createAccountSchemaMigration createAccountStateMigration createBillingSchemaMigration createFieldEncryptionRotationMigration createFrameworkSchemaMigration createJobFlowMigration createScimSchemaMigration createWebhooksSchemaMigration resolveFieldEncryptionKeyring runFieldEncryptionRotationBatch',
		types: 'PostgresRuntimeGrants',
	},
	model: {
		values: 'createFactory defineAccountModel defineModel escapeLike field ModelQuery op',
		types: 'ClassModelKey ModelAttributes',
	},
	queue: {
		values: 'defineJob JobFlows rateLimited withoutOverlapping',
		types: 'JobMiddleware',
	},
	react: {
		values: 'Form route useForm',
		types: 'FieldProps FormFields FormHandle',
	},
	routes: {
		values: 'asset defineRoutes del get group match patch post put redirect resource view',
		types: 'Context RouteRegistry',
	},
	schedule: {
		values: 'every',
		types: 'ApplicationSchedule',
	},
	services: {
		values:
			'BILLING_TOKEN CACHE_TOKEN createServiceToken ENVIRONMENT_TOKEN EVENTS_TOKEN LOGGER_TOKEN MAIL_TOKEN OUTBOX_TOKEN QUEUE_TOKEN resourceService service STORAGE_TOKEN URL_TOKEN valueService',
		types: 'ServiceToken',
	},
	storage: {
		values: 'requireStreamingStorage temporaryUrlStorage transformImageContents',
		types: 'StorageDriver',
	},
	testing: {
		values: 'signWebhookPayload testEnvironment useApplication webhookSignatureHeaderValue',
		types: 'RecordedMail TestHarness TestResponse TestUser UseApplicationOptions',
	},
	validation: {
		values:
			'exists fileReader FormRequest imageReader QueryFormRequest rule unique validationEndpoint WebFormRequest',
		types: 'ValidationRule',
	},
};

const REEXPORT = /export (type )?\{([^}]*)\} from '#(?:core|bootstrap)\/[^']+';/g;

const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);

const sorted = (names: readonly string[]) => [...names].sort();

describe('@getstrata/framework', () => {
	test('the package exports these paths and no other', () => {
		const { exports } = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'));

		expect(Object.keys(exports).sort()).toEqual(
			Object.keys(SURFACE)
				.map((path) => `./${path}`)
				.sort(),
		);
	});

	test('publishes the listed paths and no root', () => {
		const paths = sorted(Object.keys(SURFACE));

		const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'));

		expect(sorted(readdirSync(join(PACKAGE, 'src')))).toEqual(paths.map((path) => `${path}.ts`));
		expect(sorted(Object.keys(manifest.exports))).toEqual(paths.map((path) => `./${path}`));
	});

	test.each(Object.entries(SURFACE))('%s exports its listed names', async (path, listed) => {
		const source = readFileSync(join(PACKAGE, 'src', `${path}.ts`), 'utf8');

		const found = { values: [] as string[], types: [] as string[] };

		for (const [, type, names] of source.matchAll(REEXPORT)) {
			found[type ? 'types' : 'values'].push(...words(names ?? ''));
		}

		// Nothing but named re-exports: no `export *`, no default and no code of its own.
		expect(source.replace(REEXPORT, '').trim()).toBe('');
		expect(sorted(found.values)).toEqual(sorted(words(listed.values)));
		expect(sorted(found.types)).toEqual(sorted(words(listed.types)));
		expect(Object.keys(await import(`@getstrata/framework/${path}`)).sort()).toEqual(
			sorted(words(listed.values)),
		);
	});

	test('gives every name one path', () => {
		const names = Object.values(SURFACE).flatMap(({ values, types }) => [
			...words(values),
			...words(types),
		]);

		expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
	});
});

test('naming a service token does not load the application', async () => {
	const { metafile } = await Bun.build({
		entrypoints: ['packages/strata-framework/src/services.ts'],
		target: 'bun',
		metafile: true,
	});

	const inputs = Object.keys(metafile?.inputs ?? {});

	expect(inputs.filter((input) => input.includes('bootstrap/application/'))).toEqual([]);
});
