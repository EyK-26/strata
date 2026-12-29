/**
 * A signed-in account reaches its own API tokens and passkeys alone. Without workspaces no row
 * policy stands behind that: the account routes select by the owner.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { useApplication } from '../../src/bootstrap/testing';
import { accountApplication } from '../helpers/accountApplication';
import { User } from '../helpers/accountFlowFixture';

const ORIGIN = 'http://localhost';

const directory = accountApplication('ownership', {
	rls: false,
	environment: { APP_URL: ORIGIN },
});

beforeAll(directory.create);

const app = useApplication({
	root: directory.root,
	app: defineApplication({
		name: 'ownership',
		auth: defineAuth({ model: User, guards: ['session', 'api'], passkeys: true }),
	}),
	environment: directory.environment,
});

afterAll(directory.drop);

const rows = (text: string) => app.run((db) => db.execute({ text, params: [] }));

test('an account cannot delete the token, or rename or remove the passkey, of another', async () => {
	const [caller, other] = [await app.user(), await app.user()];

	const others = app.actingAs(other, { abilities: [] });

	(await others.get(`${ORIGIN}/api/v1/auth/me`)).assertOk();
	await app.run((db) =>
		db.execute({
			text: "INSERT INTO auth_passkeys (id, user_id, name, public_key, counter, device_type, backed_up) VALUES ('others', $1, 'Laptop', 'AA', 0, 'singleDevice', false)",
			params: [other.id],
		}),
	);
	const [token] = await app.run((db) =>
		db.execute<{ id: number }>({ text: 'SELECT id FROM api_tokens', params: [] }),
	);

	const passkeys = (command: Record<string, unknown>, user = caller) =>
		app
			.actingAs(user)
			.post(
				`${ORIGIN}/api/v1/auth/passkeys`,
				{ ...command, password: user.password },
				{ headers: { accept: 'application/json', origin: ORIGIN } },
			);

	const listed = await app.actingAs(caller).post(`${ORIGIN}/api/v1/auth/credentials`, {
		password: caller.password,
		revoke: `token:${token?.id}`,
	});

	expect(listed.assertOk().json).toMatchObject({ tokens: [] });
	(await passkeys({ action: 'rename', id: 'others', name: 'Mine' })).assertStatus(422);
	(await passkeys({ action: 'remove', id: 'others' })).assertStatus(422);

	(await others.get(`${ORIGIN}/api/v1/auth/me`)).assertOk();
	expect([...(await rows('SELECT name FROM auth_passkeys'))]).toEqual([{ name: 'Laptop' }]);

	// Its owner can do all of it.
	(await passkeys({ action: 'rename', id: 'others', name: 'Desk' }, other)).assertOk();
	(await passkeys({ action: 'remove', id: 'others' }, other)).assertOk();
});
