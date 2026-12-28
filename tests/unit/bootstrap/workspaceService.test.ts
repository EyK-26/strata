import { describe, expect, spyOn, test } from 'bun:test';

import { runWithAuthContext } from '#core/auth/authContext';
import { DB } from '#core/database/model';

import { createWorkspaceService } from '../../../src/bootstrap/workspaceService';

const account = { id: 7, isActive: true, authVersion: 1 };

const verified = { ...account, emailVerifiedAt: new Date('2026-01-01T00:00:00Z') };

const settings = {
	workspaces: true,
	appUrl: 'https://app.example.test:8443/start',
	selection: { subdomains: true, resolveWorkspaceId: async (): Promise<number | null> => null },
	emailVerification: true,
	storedColumns: () => ({
		revealName: (stored: string) => stored,
		revealEmail: (stored: string) => stored,
	}),
};

/** Creates with the database function answering `id`. */
async function create(
	id: number | null,
	{
		slug = 'acme',
		user = verified as Parameters<typeof runWithAuthContext>[0],
		options = settings as Parameters<typeof createWorkspaceService>[0],
	} = {},
) {
	const statements: { params: readonly unknown[] }[] = [];

	const transaction = spyOn(DB, 'transaction').mockImplementation((async (
		work: (database: unknown) => unknown,
	) =>
		work({
			execute: async (statement: { params: readonly unknown[] }) => {
				statements.push(statement);

				return [{ id }];
			},
		})) as never);

	try {
		return {
			created: await runWithAuthContext(user, 'session', () =>
				createWorkspaceService(options).create({ slug }),
			),
			statements,
		};
	} finally {
		transaction.mockRestore();
	}
}

describe('services.workspaces', () => {
	test('the signed-in account owns it, and its subdomain is returned', async () => {
		const { created, statements } = await create(12);

		expect(created).toEqual({ id: 12, slug: 'acme', url: 'https://acme.app.example.test:8443' });
		expect(statements.map(({ params }) => params)).toEqual([['acme', 7]]);
	});

	test('without subdomains the application names the host', async () => {
		const { created } = await create(12, {
			slug: 'www',
			options: { ...settings, selection: undefined },
		});

		expect(created.url).toBeUndefined();
	});

	test('reading members needs workspaces, accounts and a workspace to run in', async () => {
		await expect(
			createWorkspaceService({ ...settings, workspaces: false }).members(),
		).rejects.toThrow('needs an application with workspaces');
		await expect(
			createWorkspaceService({ ...settings, storedColumns: undefined }).members(),
		).rejects.toThrow('needs accounts');
		await expect(createWorkspaceService(settings).members()).rejects.toThrow(
			'needs a workspace to run in',
		);
	});

	test('each refusal has its own status', async () => {
		await expect(create(12, { user: null })).rejects.toMatchObject({ status: 401 });
		await expect(create(12, { user: account })).rejects.toMatchObject({
			code: 'email_unverified',
		});
		await expect(create(0)).rejects.toMatchObject({ status: 403, code: 'workspace_limit' });

		for (const slug of ['', 'A', 'a--b', 'a'.repeat(64), 'www', 'admin']) {
			await expect(create(12, { slug })).rejects.toMatchObject({ status: 422 });
		}

		await expect(create(12, { options: { ...settings, workspaces: false } })).rejects.toThrow(
			'needs an application with workspaces',
		);
	});

	test('a taken address is refused at its field, whether a workspace or a mapped host has it', async () => {
		const taken = { status: 422, details: { slug: ['This address is taken.'] } };

		await expect(create(null)).rejects.toMatchObject(taken);

		const asked: string[] = [];

		const mapped = {
			...settings,
			selection: {
				subdomains: true,
				resolveWorkspaceId: async (host: string) => {
					asked.push(host);

					return 2;
				},
			},
		};

		await expect(create(12, { options: mapped })).rejects.toMatchObject(taken);
		expect(asked).toEqual(['acme.app.example.test']);
	});

	test('an application without email verification asks for none', async () => {
		const { created } = await create(3, {
			user: account,
			options: { ...settings, emailVerification: false },
		});

		expect(created.id).toBe(3);
	});
});
