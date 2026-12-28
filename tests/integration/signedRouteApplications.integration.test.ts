import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootApplication, type BootstrappedApp, defineApplication } from '#bootstrap/application';
import { defineAuth } from '#bootstrap/auth/accounts';
import { createHttpKernel } from '#bootstrap/httpKernel';
import { defineModel, field } from '#core/database/modelAuthoring';
import { absoluteTemporarySignedUrl } from '#core/http/signedUrl';

import { enterTransport } from '../helpers/enterTransport';
import { testDatabase } from '../helpers/testDatabase';

/** The account model the auth definition needs; no request here signs in. */
class User extends defineModel({
	table: 'users',
	fields: {
		id: field.number(),
		email: field.string(),
		name: field.string(),
		tenant_id: field.number(),
	},
}) {}

const origin = 'https://signed.test';

const secret = (label: string) => `signed-route-${label}-secret-of-sufficient-length`;

const labels = ['one', 'two'] as const;

const booted: BootstrappedApp[] = [];

const databases = labels.map((label) => testDatabase(`signed_${label}`));

let root: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-signed-applications-'));
	for (const database of databases) {
		await database.create();
	}

	for (const [index, label] of labels.entries()) {
		const urls = databases[index]?.urls;

		const app = defineApplication({
			name: `signed-${label}`,
			tenancy: 'rls',
			register: {
				models: [],
				policies: [],
				jobs: [],
				listeners: [],
				observers: [],
				providers: [],
				modules: [],
				schedule: () => {},
				languages: [],
			},
			auth: defineAuth({ model: User as never, guards: ['session'] }),
			// Each application's signed links name its own workspace.
			tenants: {
				publicHost: async () => index + 1,
				resolve: async (_database, id) => ({ id, slug: label }),
			},
		});

		booted.push(
			await bootApplication(app, {
				root,
				mode: 'http',
				environment: {
					APP_ENV: 'test',
					APP_URL: origin,
					PORT: '0',
					APP_DATABASE_URL: urls?.TEST_DATABASE_URL,
					DATABASE_URL: urls?.TEST_DATABASE_URL,
					OPERATIONS_DATABASE_URL: urls?.TEST_OPERATIONS_DATABASE_URL,
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					SESSION_SECRET: `signed-route-${label}-session-secret-${'s'.repeat(32)}`,
					SIGNED_URL_SECRET: secret(label),
					KMS_ENCRYPTION_KEYRING: JSON.stringify({
						version: 2,
						activeKeyId: 'test',
						encryptionKeys: { test: '11'.repeat(32) },
						lookupKey: 'f1'.repeat(32),
					}),
				},
			}),
		);
	}
});

afterAll(async () => {
	for (const app of booted) {
		await app.application.stop();
	}

	for (const database of databases) {
		await database.drop();
	}

	await rm(root, { recursive: true, force: true });
});

test('two applications in one process each verify signed requests with their own secret', async () => {
	const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

	const kernels = booted.map((app) => createHttpKernel(app.context.dependencies));

	const signed = (label: string, workspace: number) =>
		new Request(
			absoluteTemporarySignedUrl('/signed', 60, {}, origin, secret(label), { workspace }),
			{ headers: { accept: 'application/json' } },
		);

	// Both handlers are running at once before either answers.
	const own = await Promise.all(
		kernels.map(async (kernel, index) => {
			const handle = enterTransport(
				kernel.route(
					async (_request, ports) => {
						entered[index]?.resolve();
						await entered[1 - index]?.promise;

						return Response.json({ tenant: ports.established.tenant });
					},
					{ signed: true },
				),
			);

			try {
				return await handle(signed(labels[index] ?? '', index + 1));
			} finally {
				// A refused request never enters its handler, so it must not leave the other waiting.
				entered[index]?.resolve();
			}
		}),
	);

	expect(await Promise.all(own.map((response) => response.json()))).toEqual([
		{ tenant: { id: 1, slug: 'one' } },
		{ tenant: { id: 2, slug: 'two' } },
	]);

	let handled = 0;

	for (const [index, kernel] of kernels.entries()) {
		const refused = await enterTransport(
			kernel.route(
				() => {
					handled++;

					return new Response('entered');
				},
				{ signed: true },
			),
		)(signed(labels[1 - index] ?? '', index + 1));

		expect(refused.status).toBe(403);
	}

	expect(handled).toBe(0);
});
