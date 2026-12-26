import { createHmac } from 'node:crypto';

import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

import type { SelectedSession } from '#core/contracts/persistence';

type Protocol = Pick<
	typeof import('@simplewebauthn/server'),
	| 'generateRegistrationOptions'
	| 'generateAuthenticationOptions'
	| 'verifyRegistrationResponse'
	| 'verifyAuthenticationResponse'
>;

interface Config {
	readonly appUrl: string;
	readonly appName: string;
	readonly tokenPepper: string;
}

interface Device {
	id: string;
	name: string;
}

type Purpose = 'session' | 'token' | 'register';

// Some authenticators omit topOrigin in cross-origin frames. This flow is same-origin only.
function sameOrigin(clientData: string) {
	try {
		if (typeof clientData !== 'string') {
			return false;
		}

		const data: { crossOrigin?: boolean; topOrigin?: string } = JSON.parse(
			Buffer.from(clientData, 'base64url').toString('utf8'),
		);

		return !data.crossOrigin && data.topOrigin === undefined;
	} catch {
		return false;
	}
}

/** Operations run in the current account's locked transaction and identifier scope. */
export function passkeyAccount(
	protocol: Protocol,
	config: Config,
	database: Pick<SelectedSession, 'execute'>,
	account: { id: number; email: string; name?: string | null; auth_version: number },
	workspace: string,
	/** The origin of the request's host, from `passkeyOrigin`. */
	expectedOrigin: string,
) {
	const { hostname: rpID, protocol: scheme } = new URL(config.appUrl);

	if (scheme !== 'https:' && !(scheme === 'http:' && rpID === 'localhost')) {
		throw new Error('Passkeys require an HTTPS APP_URL or http://localhost.');
	}

	const userID = createHmac('sha256', config.tokenPepper)
		.update('passkey:' + account.id)
		.digest();

	const user = account.id;

	function devices() {
		return database.execute<Device>({
			text: 'SELECT id, name FROM auth_passkeys WHERE user_id = $1 ORDER BY name,id',
			params: [user],
		});
	}

	async function rename(id: string, name: string) {
		const rows = await database.execute({
			text: 'UPDATE auth_passkeys SET name = $3 WHERE user_id = $1 AND id = $2 RETURNING id',
			params: [user, id, name],
		});

		return rows.length === 1;
	}

	async function remove(id: string) {
		const rows = await database.execute({
			text: 'DELETE FROM auth_passkeys WHERE user_id = $1 AND id = $2 RETURNING id',
			params: [user, id],
		});

		return rows.length === 1;
	}

	async function begin(purpose: Purpose) {
		const options =
			purpose === 'register'
				? await protocol.generateRegistrationOptions({
						rpID,
						rpName: config.appName,
						userID,
						userName: account.email,
						userDisplayName: account.name?.trim() || account.email,
						authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
						excludeCredentials: (await devices()).map(({ id }) => ({ id })),
					})
				: await protocol.generateAuthenticationOptions({ rpID, userVerification: 'required' });

		await database.execute({
			text: `INSERT INTO auth_passkey_challenges (user_id,purpose,workspace,auth_version,challenge,expires_at)
				VALUES ($1,$2,$3,$4,$5,clock_timestamp() + interval '5 minutes')
				ON CONFLICT (user_id,purpose) DO UPDATE SET workspace = EXCLUDED.workspace, auth_version = EXCLUDED.auth_version,
					challenge = EXCLUDED.challenge, expires_at = EXCLUDED.expires_at`,
			params: [user, purpose, workspace, account.auth_version, options.challenge],
		});

		return options;
	}

	async function consume(purpose: Purpose) {
		const [row] = await database.execute<{ challenge: string }>({
			text: `DELETE FROM auth_passkey_challenges WHERE user_id = $1 AND purpose = $2 AND workspace = $3 AND auth_version = $4
			AND expires_at > clock_timestamp() RETURNING challenge`,
			params: [user, purpose, workspace, account.auth_version],
		});

		return row?.challenge;
	}

	async function register(response: RegistrationResponseJSON, name: string) {
		const expectedChallenge = await consume('register');

		if (
			!expectedChallenge ||
			!sameOrigin(response.response?.clientDataJSON) ||
			(await devices()).length >= 10
		) {
			return false;
		}

		const result = await protocol
			.verifyRegistrationResponse({
				response,
				expectedChallenge,
				expectedOrigin,
				expectedRPID: rpID,
				requireUserVerification: true,
			})
			.catch(() => null);

		if (!result?.verified) {
			return false;
		}

		const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;

		const rows = await database.execute({
			text: `INSERT INTO auth_passkeys (id,user_id,name,public_key,counter,device_type,backed_up)
			VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING RETURNING id`,
			params: [
				credential.id,
				user,
				name,
				Buffer.from(credential.publicKey).toString('base64url'),
				credential.counter,
				credentialDeviceType,
				credentialBackedUp,
			],
		});

		return rows.length === 1;
	}

	async function authenticate(purpose: 'session' | 'token', response: AuthenticationResponseJSON) {
		const expectedChallenge = await consume(purpose);

		if (
			!expectedChallenge ||
			!sameOrigin(response.response?.clientDataJSON) ||
			response.response.userHandle !== userID.toString('base64url') ||
			typeof response.id !== 'string' ||
			!/^[a-zA-Z0-9_-]{1,1364}$/.test(response.id)
		) {
			return false;
		}

		const [device] = await database.execute<{
			public_key: string;
			counter: string;
			device_type: string;
		}>({
			text: 'SELECT public_key,counter,device_type FROM auth_passkeys WHERE user_id = $1 AND id = $2 FOR UPDATE',
			params: [user, response.id],
		});

		if (!device) {
			return false;
		}

		const result = await protocol
			.verifyAuthenticationResponse({
				response,
				expectedChallenge,
				expectedOrigin,
				expectedRPID: rpID,
				requireUserVerification: true,
				credential: {
					id: response.id,
					publicKey: Buffer.from(device.public_key, 'base64url'),
					counter: Number(device.counter),
				},
			})
			.catch(() => null);

		if (
			!result?.verified ||
			result.authenticationInfo.credentialDeviceType !== device.device_type
		) {
			return false;
		}

		await database.execute({
			text: 'UPDATE auth_passkeys SET counter = $3, backed_up = $4 WHERE user_id = $1 AND id = $2',
			params: [
				user,
				response.id,
				result.authenticationInfo.newCounter,
				result.authenticationInfo.credentialBackedUp,
			],
		});

		return true;
	}

	return { devices, rename, remove, begin, register, authenticate };
}

export async function forgetPasskeys(database: Pick<SelectedSession, 'execute'>, user: number) {
	await database.execute({
		text: 'DELETE FROM auth_passkey_challenges WHERE user_id = $1',
		params: [user],
	});
	await database.execute({ text: 'DELETE FROM auth_passkeys WHERE user_id = $1', params: [user] });
}
