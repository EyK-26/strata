import { createHash, createHmac } from 'node:crypto';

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

type Database = Pick<SelectedSession, 'execute'>;

/** The challenge the browser says it answered. */
function answeredChallenge(clientData: unknown) {
	// Only text is an answer.
	if (typeof clientData !== 'string') {
		return null;
	}

	try {
		const data: { challenge?: unknown; crossOrigin?: boolean; topOrigin?: string } = JSON.parse(
			Buffer.from(clientData, 'base64url').toString('utf8'),
		);

		return typeof data.challenge === 'string'
			? // Some authenticators omit topOrigin in cross-origin frames. This flow is same-origin only.
				{ challenge: data.challenge, sameOrigin: !data.crossOrigin && data.topOrigin === undefined }
			: null;
	} catch {
		return null;
	}
}

const challengeId = (challenge: string) => createHash('sha256').update(challenge).digest('hex');

/** One row per issued challenge, found again by the answer to it. */
async function storeChallenge(
	database: Database,
	challenge: string,
	owner: { id: number; auth_version: number } | null,
	purpose: Purpose,
	workspaceId: number,
) {
	await database.execute({
		text: `INSERT INTO auth_passkey_challenges (id,user_id,purpose,workspace_id,auth_version,expires_at)
			VALUES ($1,$2,$3,$4,$5,clock_timestamp() + interval '5 minutes')`,
		params: [
			challengeId(challenge),
			owner?.id ?? null,
			purpose,
			workspaceId,
			owner?.auth_version ?? 0,
		],
	});
}

/**
 * Sign-in options and the stored challenge they ask for. An address with no account to sign
 * in to gets both as well, owned by nobody, so it cannot be told apart.
 */
export async function passkeySignInOptions(
	protocol: Pick<Protocol, 'generateAuthenticationOptions'>,
	config: Pick<Config, 'appUrl'>,
	database: Database,
	owner: { id: number; auth_version: number } | null,
	purpose: 'session' | 'token',
	workspaceId: number,
) {
	const options = await protocol.generateAuthenticationOptions({
		rpID: new URL(config.appUrl).hostname,
		userVerification: 'required',
	});

	await storeChallenge(database, options.challenge, owner, purpose, workspaceId);

	return options;
}

/** Operations run in the current account's locked transaction and identifier scope. */
export function passkeyAccount(
	protocol: Protocol,
	config: Config,
	database: Database,
	account: { id: number; email: string; name?: string | null; auth_version: number },
	workspaceId: number,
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
		if (purpose !== 'register') {
			return passkeySignInOptions(protocol, config, database, account, purpose, workspaceId);
		}

		const options = await protocol.generateRegistrationOptions({
			rpID,
			rpName: config.appName,
			userID,
			userName: account.email,
			userDisplayName: account.name?.trim() || account.email,
			authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
			excludeCredentials: (await devices()).map(({ id }) => ({ id })),
		});

		await storeChallenge(database, options.challenge, account, purpose, workspaceId);

		return options;
	}

	/** Spends the challenge `clientData` answers, and no other; undefined when it answers none. */
	async function consume(purpose: Purpose, clientData: string) {
		const answered = answeredChallenge(clientData);

		if (!answered) {
			return undefined;
		}

		const rows = await database.execute({
			text: `DELETE FROM auth_passkey_challenges WHERE id = $1 AND user_id = $2 AND purpose = $3
				AND workspace_id = $4 AND auth_version = $5 AND expires_at > clock_timestamp() RETURNING id`,
			params: [challengeId(answered.challenge), user, purpose, workspaceId, account.auth_version],
		});

		return rows.length === 1 && answered.sameOrigin ? answered.challenge : undefined;
	}

	async function register(response: RegistrationResponseJSON, name: string) {
		// The library decodes it without looking at its type.
		if (typeof response.response?.attestationObject !== 'string') {
			return false;
		}

		const expectedChallenge = await consume('register', response.response.clientDataJSON);

		if (!expectedChallenge || (await devices()).length >= 10) {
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
		const expectedChallenge = await consume(purpose, response.response?.clientDataJSON);

		if (
			!expectedChallenge ||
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

export async function forgetPasskeys(database: Database, user: number) {
	await database.execute({
		text: 'DELETE FROM auth_passkey_challenges WHERE user_id = $1',
		params: [user],
	});
	await database.execute({ text: 'DELETE FROM auth_passkeys WHERE user_id = $1', params: [user] });
}
