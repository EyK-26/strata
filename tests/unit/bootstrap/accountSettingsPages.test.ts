/** What `/account` and `/members` do with the outcomes of their workflows. */
import { expect, test } from 'bun:test';

import type { AccountViews } from '#bootstrap/auth/accountPageController';
import { createAccountProfile } from '#bootstrap/auth/accountProfile';
import { AccountSettingsController } from '#bootstrap/auth/accountSettingsController';
import { MembersWebController } from '#bootstrap/auth/membersWebController';
import { listWorkspaceMembers } from '#bootstrap/membershipService';
import type { BusinessRouteHandler } from '#bootstrap/persistenceContracts';
import { HttpError, ValidationError } from '#core/errors/http';

import { authControllerPorts } from '../../helpers/authControllerPorts.ts';

const flash = { cookieName: 'flash', secret: 'account-pages-flash-secret', production: false };

/** What a page was given, and what its `useForm` shows. */
const views: AccountViews = {
	async render(_name, data, options) {
		return Response.json(
			{ data, errors: options?.form?.errors ?? {}, old: options?.form?.old ?? {} },
			{ status: options?.status ?? 200 },
		);
	},
};

const user = { id: 8, authVersion: 1, isActive: true };

const ports = {
	...authControllerPorts,
	auth: { ...authControllerPorts.auth, requireUser: async () => user },
} as never as Parameters<BusinessRouteHandler>[1];

function post(path: string, fields: Record<string, string>) {
	return new Request(`https://app.example.test${path}`, {
		method: 'POST',
		body: new URLSearchParams(fields),
	});
}

function settings(
	workflows: Record<string, unknown>,
	record: Record<string, string | null> = { name: null, email: null, password: '' },
) {
	return new AccountSettingsController(
		{
			workflows: workflows as never,
			flash,
			accounts: { directory: () => ({ findByIdOrThrow: async () => record }) },
		},
		views,
	);
}

const email = { email: 'new@example.test', current_password: 'secret' };

const password = { current_password: 'secret', password: 'A-long-enough-password-1' };

test('an account that signs in through a provider is shown no password to prove', async () => {
	const shown = await settings({}).showAccount(
		new Request('https://app.example.test/account'),
		ports,
	);

	expect(await shown.json()).toMatchObject({
		data: { name: '', email: '', hasPassword: false, mfa: false },
	});
});

test('an address that takes effect at once signs the account out', async () => {
	for (const [status, location] of [
		['changed', '/login'],
		['unchanged', '/account'],
	]) {
		const answer = await settings({ changeEmail: async () => ({ status }) }).changeEmail(
			post('/account/email', email),
			ports,
		);

		expect(answer.headers.get('location')).toBe(location as string);
		expect(answer.headers.getSetCookie().join()).toContain('flash=');
	}
});

test('a throttled proof shows on the page, and an unavailable throttle is answered as is', async () => {
	for (const [method, path, fields] of [
		['changeEmail', '/account/email', email],
		['changePassword', '/account/password', password],
	] as const) {
		const refused = (response: Response) =>
			settings({ [method]: async () => ({ status: 'refused', response }) })[method](
				post(path, fields),
				ports,
			);

		const limited = await refused(
			new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
		);

		expect(limited.status).toBe(429);
		expect(limited.headers.get('retry-after')).toBe('30');
		expect(await limited.json()).toMatchObject({
			errors: { form: ['Too many attempts. Try again shortly.'] },
		});
		expect((await refused(new Response(null, { status: 429 }))).headers.has('retry-after')).toBe(
			false,
		);

		const unavailable = new Response(null, { status: 503 });

		expect(await refused(unavailable)).toBe(unavailable);
	}
});

test('an address the workflow refuses shows at its field, and other failures are thrown', async () => {
	const failing = (error: Error) =>
		settings({
			changeEmail: async () => {
				throw error;
			},
		}).changeEmail(post('/account/email', email), ports);

	const refused = await failing(new ValidationError('Refused', { email: ['Not that one.'] }));

	expect(await refused.json()).toMatchObject({
		errors: { email: ['Not that one.'] },
		old: { email: 'new@example.test' },
	});
	await expect(failing(new Error('down'))).rejects.toThrow('down');
});

test('a malformed address is refused before any proof is asked for', async () => {
	const answer = await settings({}).changeEmail(
		post('/account/email', { email: '', current_password: 'secret' }),
		ports,
	);

	expect(answer.status).toBe(422);
});

test('a name is not saved for a session the account has ended', async () => {
	const profile = createAccountProfile(
		{} as never,
		{} as never,
		{} as never,
		{
			withAccount: async (
				child: unknown,
				_id: number,
				work: (record: unknown, child: unknown) => unknown,
			) => work({ is_active: true, auth_version: 2 }, child),
		} as never,
		{} as never,
		{} as never,
	);

	await expect(profile.changeName(ports, user, { name: 'New' })).rejects.toThrow(
		'Account changed. Sign in again.',
	);
});

test('members are listed by name, then by id, in a transaction of their own', async () => {
	const row = (id: number, name: string) => ({
		id,
		name,
		email: null,
		role: 'member',
		status: 'active',
		active: true,
	});

	const rows = [row(3, 'Zed'), row(2, 'Ada'), row(1, 'Ada')];

	const members = await listWorkspaceMembers(
		{
			transaction: async (work: (tx: unknown) => unknown) =>
				work({ afterCommit: () => {}, execute: async () => rows }),
		} as never,
		{ revealName: (stored) => stored, revealEmail: (stored) => stored },
	);

	expect(members.map(({ id }) => id)).toEqual([1, 2, 3]);
});

test('a membership change that fails on the server is thrown, not shown', async () => {
	const members = new MembersWebController(
		{
			workflows: {
				changeWorkspaceMembership: async () => {
					throw new HttpError(503, 'Unavailable');
				},
			} as never,
			flash,
		},
		views,
	);

	await expect(
		members.changeMember(post('/members', { action: 'suspend', userId: '9' }), ports),
	).rejects.toThrow('Unavailable');
});
