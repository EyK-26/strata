import { expect, test } from 'bun:test';

import * as protocol from '@simplewebauthn/server';

import { forgetPasskeys, passkeyAccount } from '#bootstrap/auth/passkeys';
import type { SqlStatement } from '#core/database/session';

const user = { id: 37, email: 'member@example.test', auth_version: 9 };

const config = { appName: 'Example', appUrl: 'https://example.test', tokenPepper: 'test-only' };

function fixtureDatabase() {
	return {
		calls: [] as SqlStatement[],
		results: [] as unknown[][],
		async execute<Row>(statement: SqlStatement) {
			this.calls.push(statement);

			return (this.results.shift() ?? []) as Row[];
		},
	};
}

const common = {
	id: 'aWQ',
	rawId: 'aWQ',
	type: 'public-key' as const,
	clientExtensionResults: {},
};

const clientDataJSON = Buffer.from('{}').toString('base64url');

const registration = { ...common, response: { clientDataJSON, attestationObject: 'AA' } };

test('passkeys bind UV challenges to account, workspace, purpose and credential epoch', async () => {
	const database = fixtureDatabase();

	expect(() =>
		passkeyAccount(
			protocol,
			{ ...config, appUrl: 'http://example.test' },
			database,
			user,
			'5',
			'http://example.test',
		),
	).toThrow('HTTPS');
	const keys = passkeyAccount(protocol, config, database, user, '5', new URL(config.appUrl).origin);

	database.results.push([{ id: 'aWQ', name: 'Laptop' }]);
	const options = await keys.begin('register');

	if (!('user' in options)) {
		throw new Error('Expected registration options');
	}

	expect(options.authenticatorSelection?.userVerification).toBe('required');
	expect(options.excludeCredentials?.[0]?.id).toBe('aWQ');
	expect(database.calls.at(-1)?.params).toEqual([37, 'register', '5', 9, options.challenge]);
	expect((await keys.begin('session')).challenge).not.toBe(options.challenge);
	expect(await keys.register(registration, 'Test')).toBe(false);
	expect(database.calls.at(-1)?.text).toContain('expires_at > clock_timestamp()');
	const challenge = [{ challenge: 'first' }];

	database.results.push(challenge, [], challenge, challenge);
	expect(await keys.register(registration, 'Test')).toBe(false);
	expect(
		await keys.register(
			{ ...registration, response: { ...registration.response, clientDataJSON: 'bad' } },
			'Test',
		),
	).toBe(false);
	database.results.push(challenge);
	expect(await keys.register(JSON.parse('{"response":{}}'), 'Test')).toBe(false);
	const assertion = {
		...common,
		response: {
			clientDataJSON,
			authenticatorData: 'AA',
			signature: 'AA',
			userHandle: options.user.id,
		},
	};

	expect(
		await keys.authenticate('session', {
			...assertion,
			response: { ...assertion.response, userHandle: 'wrong' },
		}),
	).toBe(false);
	database.results.push(challenge, [], challenge, [{ public_key: 'AA', counter: '7' }]);
	expect(await keys.authenticate('session', assertion)).toBe(false);
	expect(await keys.authenticate('session', assertion)).toBe(false);
	expect(database.calls.at(-1)?.text).toContain('FOR UPDATE');
	expect(database.calls.at(-1)?.params).toEqual([37, 'aWQ']);
});

test('verified devices persist key material and advance a locked counter, then recovery forgets all keys', async () => {
	const database = fixtureDatabase();

	const origin = config.appUrl;

	const rpID = 'example.test';

	const credential = { id: 'aWQ', publicKey: new Uint8Array([0]), counter: 7 };

	const info = {
		credentialDeviceType: 'singleDevice' as const,
		credentialBackedUp: false,
		userVerified: true,
		origin,
		rpID,
	};

	const keys = passkeyAccount(
		{
			...protocol,
			async verifyRegistrationResponse(input) {
				expect(input.requireUserVerification).toBe(true);
				expect(input.expectedOrigin).toBe(origin);
				expect(input.expectedRPID).toBe(rpID);

				return {
					verified: true,
					registrationInfo: {
						...info,
						credential,
						fmt: 'none',
						aaguid: '',
						credentialType: 'public-key',
						attestationObject: new Uint8Array(),
					},
				};
			},
			async verifyAuthenticationResponse(input) {
				expect(input.requireUserVerification).toBe(true);
				expect(input.expectedChallenge).toBe('second');
				expect(input.credential.counter).toBe(7);

				return {
					verified: true,
					authenticationInfo: { ...info, newCounter: 8, credentialID: credential.id },
				};
			},
		},
		config,
		database,
		user,
		'5',
		new URL(config.appUrl).origin,
	);

	const options = await keys.begin('register');

	if (!('user' in options)) {
		throw new Error('Expected registration options');
	}

	database.results.push(
		[{ challenge: 'first' }],
		[],
		[{}],
		[{ challenge: 'second' }],
		[{ public_key: 'AA', counter: '7', device_type: 'singleDevice' }],
		[],
		[{}],
		[{}],
	);
	expect(await keys.register(registration, 'Laptop')).toBe(true);
	expect(database.calls.at(-1)?.params).toEqual([
		'aWQ',
		37,
		'Laptop',
		'AA',
		7,
		'singleDevice',
		false,
	]);
	expect(
		await keys.authenticate('token', {
			...common,
			response: {
				clientDataJSON,
				authenticatorData: 'AA',
				signature: 'AA',
				userHandle: options.user.id,
			},
		}),
	).toBe(true);
	expect(database.calls.at(-1)?.params).toEqual([37, 'aWQ', 8, false]);
	expect(await keys.rename('aWQ', 'Desk')).toBe(true);
	expect(database.calls.at(-1)?.params).toEqual([37, 'aWQ', 'Desk']);
	expect(await keys.remove('aWQ')).toBe(true);
	expect(database.calls.at(-1)?.params).toEqual([37, 'aWQ']);
	await forgetPasskeys(database, user.id);
	expect(database.calls.slice(-2).map((row) => row.text)).toEqual([
		'DELETE FROM auth_passkey_challenges WHERE user_id = $1',
		'DELETE FROM auth_passkeys WHERE user_id = $1',
	]);
});
