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

test('several challenges stay open, and an assertion spends its own alone, in its own workspace', async () => {
	const isolated = await createIsolatedPostgres('passkey_challenges');

	const sql = new SQL(postgresUrlOptions(isolated.url));

	try {
		await createAccountSchemaMigration('0001_account_schema', { rls: false }).up(sql);
		await sql.unsafe(
			"INSERT INTO users (id,name,email,email_lookup,password) VALUES (1,'One','one@test','one@test','x')",
		);

		const database = {
			execute: async <Row>({ text, params }: { text: string; params: readonly unknown[] }) =>
				[...(await sql.unsafe(text, [...params]))] as Row[],
		};

		const verified: string[] = [];

		const inWorkspace = (workspaceId: number) =>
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
				{ id: 1, email: 'one@test', auth_version: 1 },
				workspaceId,
				config.appUrl,
			);

		const keys = inWorkspace(1);

		const owner = await keys.begin('session');

		// A later request, for this address or another, leaves the challenge open.
		const other = await keys.begin('session');

		await passkeySignInOptions(protocol, config, database, null, 'session', 1);
		await sql.unsafe(
			"INSERT INTO auth_passkeys (id,user_id,name,public_key,counter,device_type,backed_up) VALUES ('key',1,'Laptop','AA',0,'singleDevice',false)",
		);

		const open = async () =>
			[
				...(await sql.unsafe(
					'SELECT user_id FROM auth_passkey_challenges ORDER BY user_id NULLS LAST',
				)),
			].map((row) => row.user_id);

		expect(await open()).toEqual([1, 1, null]);

		const assert = (challenge: string, account = keys) =>
			account.authenticate('session', {
				id: 'key',
				rawId: 'key',
				type: 'public-key',
				clientExtensionResults: {},
				response: {
					clientDataJSON: answer(challenge),
					authenticatorData: 'AA',
					signature: 'AA',
					userHandle: new Bun.CryptoHasher('sha256', config.tokenPepper)
						.update('passkey:1')
						.digest('base64url'),
				},
			});

		// In another workspace the same account's answer leaves the challenge open.
		expect(await assert(owner.challenge, inWorkspace(2))).toBe(false);
		expect(verified).toEqual([]);
		expect(await open()).toEqual([1, 1, null]);

		await assert(owner.challenge);
		await assert(owner.challenge);
		expect(verified).toEqual([owner.challenge]);
		expect(await open()).toEqual([1, null]);
		await assert(other.challenge);
		expect(verified).toEqual([owner.challenge, other.challenge]);
		expect(await open()).toEqual([null]);
	} finally {
		await sql.close();
		await isolated.drop();
	}
});
