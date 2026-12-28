/** Account mails of an application whose front end is its own: `links` in `defineAuth`. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { defineModel } from '#core/database/modelAuthoring';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { useApplication } from '../../src/bootstrap/testing';
import { userFields } from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { testDatabase } from '../helpers/testDatabase';

class User extends defineModel({ table: 'users', fields: userFields }) {
	static $fillable = ['name', 'email', 'password', 'tenant_id'] as const;
	static $timestamps = false;
}

const accounts = (links: Record<string, string>) =>
	defineApplication({
		name: 'links',
		tenancy: 'rls',
		tenants: { subdomains: true },
		auth: defineAuth({
			model: User,
			guards: ['api'],
			workspaceGrants: { owner: [], admin: [], member: [] },
			links,
		}),
	});

const application = accounts({
	resetPassword: 'https://{workspace}.front.test/new-password',
	verifyEmail: 'https://front.test/#/confirm',
	invitation: 'https://front.test/join',
});

const source = (path: string) => JSON.stringify(resolve(import.meta.dir, '../..', path));

const database = testDatabase('links');

const root = mkdtempSync(join(tmpdir(), 'strata-links-'));

const environment = {
	APP_ENV: 'test',
	OTEL_SDK_DISABLED: 'true',
	SESSION_SECRET: 'links-session-secret-of-sufficient-length',
	SIGNED_URL_SECRET: 'links-signing-secret-of-sufficient-length',
	TOKEN_HASH_PEPPER: 'links-token-pepper-of-sufficient-length',
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	...database.urls,
};

beforeAll(async () => {
	await mkdir(join(root, 'src/db/migrations'), { recursive: true });
	await symlink(resolve(import.meta.dir, '../../node_modules'), join(root, 'node_modules'));
	await writeFile(join(root, 'src/app.ts'), '');
	await writeFile(
		join(root, 'src/db/migrations/0001_framework.ts'),
		`import { createFrameworkSchemaMigration } from ${source('src/core/database/migrations/runner.ts')};
export default createFrameworkSchemaMigration('0001_framework', { rls: true });`,
	);
	await writeFile(
		join(root, 'src/db/migrations/0002_accounts.ts'),
		`import { createAccountSchemaMigration } from ${source('src/bootstrap/auth/accountSchema.ts')};
export default createAccountSchemaMigration('0002_accounts', { rls: true });`,
	);
	await database.create();
});

describe('account mails with a front end of their own', () => {
	const app = useApplication({ app: application, root, environment });

	afterAll(async () => {
		await database.drop();
		await rm(root, { recursive: true, force: true });
	});

	/** The one link of the latest mail to `address`, once delivery after the response is done. */
	async function mailed(address: string): Promise<URL> {
		for (let attempt = 0; attempt < 500; attempt++) {
			const body = app.mail.sent().findLast(({ to }) => to === address)?.body;

			const link = body?.match(/https:\/\/\S+/)?.[0];

			if (link) {
				return new URL(link);
			}

			await Bun.sleep(10);
		}

		throw new Error(`No link was mailed to ${address}.`);
	}

	/** What a request says about its own origin changes no link. */
	const headers = {
		origin: 'https://elsewhere.test',
		'x-forwarded-host': 'elsewhere.test',
		'x-forwarded-proto': 'https',
	};

	test('a reset link leads to the front end, which posts the query back', async () => {
		const member = await app.user({ email: 'reset@example.test' });

		(
			await app.post('/api/v1/auth/forgot-password', { email: member.email }, { headers })
		).assertOk();

		const link = await mailed(member.email);

		expect(`${link.origin}${link.pathname}`).toBe('https://default.front.test/new-password');

		const changed = new URLSearchParams(link.search);

		changed.set('email', 'other@example.test');

		const post = (search: string) =>
			app.post(`/api/v1/auth/reset-password${search}`, { password: 'Another-long-password-1' });

		(await post(`?${changed}`)).assertStatus(403);
		(await post(link.search)).assertOk();
	});

	test('a verification link leads to the front end, which posts the query back', async () => {
		const member = await app.user({ email: 'verify@example.test', verified: false });

		const client = app.actingAs(member);

		(await client.post('/api/v1/auth/verification-notification', {}, { headers })).assertOk();

		const link = await mailed(member.email);

		expect(link.href.split('?')[0]).toBe('https://front.test/#/confirm');

		const query = link.hash.slice(link.hash.indexOf('?'));

		(await client.post(`/api/v1/auth/verify-email${query}&extra=1`)).assertStatus(403);
		(await client.post(`/api/v1/auth/verify-email${query}`)).assertOk();
	});

	test('an invitation leads to the front end, which posts the query back', async () => {
		const owner = await app.user({ role: 'owner', email: 'owner@example.test' });

		(
			await app
				.actingAs(owner)
				.post(
					'/api/v1/workspace/memberships',
					{ action: 'invite', email: 'guest@example.test', role: 'member' },
					{ headers },
				)
		).assertStatus(202);

		const link = await mailed('guest@example.test');

		expect(`${link.origin}${link.pathname}`).toBe('https://front.test/join');

		const body = { name: 'Guest', password: 'Another-long-password-1' };

		const register = (search: string) => app.post(`/api/v1/auth/register${search}`, body);

		(await register(link.search.replace('expires=', 'expires=1'))).assertStatus(404);
		(await register(link.search)).assertStatus(201);
	});

	test('a link that cannot be mailed is refused at start, by its name', async () => {
		for (const [links, refusal] of [
			[{ resetPassword: '/reset' }, /"links\.resetPassword" must be an absolute http or https URL/],
			[{ verifyEmail: 'ftp://front.test/' }, /"links\.verifyEmail" must be an absolute/],
			[{ invitation: 'https://front.test/join?a=1' }, /"links\.invitation" must be an absolute/],
			[{ resetPasswrd: 'https://front.test/' }, /"links\.resetPasswrd" is no link/],
		] as const) {
			await expect(
				composeApplication(accounts(links), { root }).boot({
					environment: {
						...environment,
						DATABASE_URL: database.urls.TEST_DATABASE_URL,
						OPERATIONS_DATABASE_URL: database.urls.TEST_OPERATIONS_DATABASE_URL,
					},
					mode: 'command',
					migrate: false,
				}),
			).rejects.toThrow(refusal);
		}
	});
});
