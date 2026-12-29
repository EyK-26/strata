import { expect, test } from 'bun:test';

import * as protocol from '@simplewebauthn/server';
import { SQL } from 'bun';

import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { passkeyAccount, passkeySignInOptions } from '../../src/bootstrap/auth/passkeys';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';

const config = { appName: 'Example', appUrl: 'https://example.test', tokenPepper: 'test-only' };

const answer = (challenge: string) =>
	Buffer.from(JSON.stringify({ challenge })).toString('base64url');

test('several challenges stay open, and an assertion spends its own alone, for its own account, workspace and purpose', async () => {
	const isolated = await createIsolatedPostgres('passkey_challenges');

	const sql = new SQL(postgresUrlOptions(isolated.url));

	try {
		await createAccountSchemaMigration('0001_account_schema', { rls: false }).up(sql);
		await sql.unsafe(
			"INSERT INTO users (id,name,email,email_lookup,password) VALUES (1,'One','one@test','one@test','x'),(2,'Two','two@test','two@test','x')",
		);

		const database = {
			execute: async <Row>({ text, params }: { text: string; params: readonly unknown[] }) =>
				[...(await sql.unsafe(text, [...params]))] as Row[],
		};

		const verified: string[] = [];

		const account = ({ id = 1, epoch = 1, workspace = 1 } = {}) =>
			passkeyAccount(
				{
					...protocol,
					async verifyAuthenticationResponse(input) {
						verified.push(input.expectedChallenge as string);

						return Promise.reject(new Error('Not a real signature.'));
					},
				},
				config,
				database,
				{ id, email: 'account@test', auth_version: epoch },
				workspace,
				config.appUrl,
			);

		const keys = account();

		const owner = await keys.begin('session');

		// A later request, for this address or another, leaves the challenge open.
		const other = await keys.begin('session');

		await passkeySignInOptions(protocol, config, database, null, 'session', 1);
		await sql.unsafe(
			"INSERT INTO auth_passkeys (id,user_id,name,public_key,counter,device_type,backed_up) VALUES ('key',1,'Laptop','AA',0,'singleDevice',false),('other',2,'Phone','AA',0,'singleDevice',false)",
		);

		const open = async () =>
			[
				...(await sql.unsafe(
					'SELECT user_id FROM auth_passkey_challenges ORDER BY user_id NULLS LAST',
				)),
			].map((row) => row.user_id);

		expect(await open()).toEqual([1, 1, null]);

		const assert = (
			challenge: string,
			signer = keys,
			purpose: 'session' | 'token' = 'session',
			{ key = 'key', owner = 1 } = {},
		) =>
			signer.authenticate(purpose, {
				id: key,
				rawId: key,
				type: 'public-key',
				clientExtensionResults: {},
				response: {
					clientDataJSON: answer(challenge),
					authenticatorData: 'AA',
					signature: 'AA',
					userHandle: new Bun.CryptoHasher('sha256', config.tokenPepper)
						.update(`passkey:${owner}`)
						.digest('base64url'),
				},
			});

		const second = { key: 'other', owner: 2 };

		// Another workspace, purpose or account, or a later epoch of the account, leaves it open.
		expect(await assert(owner.challenge, account({ workspace: 2 }))).toBe(false);
		expect(await assert(owner.challenge, keys, 'token')).toBe(false);
		expect(await assert(owner.challenge, account({ id: 2 }), 'session', second)).toBe(false);
		expect(await assert(owner.challenge, account({ epoch: 2 }))).toBe(false);
		expect(verified).toEqual([]);
		expect(await open()).toEqual([1, 1, null]);

		await assert(owner.challenge);
		await assert(owner.challenge);
		expect(verified).toEqual([owner.challenge]);
		expect(await open()).toEqual([1, null]);
		await assert(other.challenge);
		expect(verified).toEqual([owner.challenge, other.challenge]);
		expect(await open()).toEqual([null]);

		// The passkey and the handle of another account sign nobody in to this one.
		for (const theirs of [{ key: 'other' }, { owner: 2 }]) {
			const { challenge } = await keys.begin('session');

			expect(await assert(challenge, keys, 'session', theirs)).toBe(false);
		}

		expect(verified).toHaveLength(2);
	} finally {
		await sql.close();
		await isolated.drop();
	}
});
