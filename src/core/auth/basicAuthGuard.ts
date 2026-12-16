import {
	authenticateProof,
	type AuthOutcome,
	authUserFromOutcome,
} from '@getstrata/core/auth/authOutcome';
import { UnprocessableEntityError } from '@getstrata/core/errors/http';
import type { AuthEvents } from '@getstrata/core/security/securityEvents';

import type {
	AuthAccountLookup,
	AuthCredentialVerifier,
	AuthEmailLookup,
	AuthUserRecord,
} from '../contracts/authUserDirectory';
import type { MfaSecretCodec } from '../crypto/mfaSecret';
import { authorizationScheme, readBasicCredentials } from '../http/statelessAuth';
import type { CredentialAdmission } from '../http/throttleMiddleware';

import { isAccountActive, isAuthUserActive } from './accountState';
import type { AuthUser } from './authContext';
import type { AuthGuard } from './guard';
import { verifyAccountPassword, verifyPassword } from './password';
import { completePasswordLogin } from './passwordLogin';
import { requireAuthCapability } from './requireAuthCapability';

type BasicAuthGuardOptions = {
	accounts: AuthAccountLookup;
	mfaSecrets: MfaSecretCodec;
	tokenPepper?: string;
	credentialAdmission?: CredentialAdmission;
	authEvents?: AuthEvents;
	persistRecovery(record: AuthUserRecord, hash: string): Promise<boolean>;
	persistTotp?(record: AuthUserRecord, step: number): Promise<boolean>;
} & (
	| { emailLookup: AuthEmailLookup; credentials?: AuthCredentialVerifier }
	| { emailLookup?: AuthEmailLookup; credentials: AuthCredentialVerifier }
);

class CredentialAdmissionError extends Error {
	constructor(readonly response: Response) {
		super('Credential admission refused.');
	}
}

class BasicAuthGuard implements AuthGuard {
	readonly schemes = Object.freeze(['basic']);

	constructor(private readonly options: BasicAuthGuardOptions) {
		requireAuthCapability<AuthAccountLookup>(
			options.accounts,
			['findByIdOrThrow'],
			'Basic account',
		);
		requireAuthCapability<Pick<BasicAuthGuardOptions, 'persistRecovery'>>(
			options,
			['persistRecovery'],
			'Basic recovery',
		);
		requireAuthCapability<MfaSecretCodec>(
			options.mfaSecrets,
			['revealMfaSecret'],
			'Basic MFA codec',
		);

		if (options.emailLookup !== undefined) {
			requireAuthCapability<AuthEmailLookup>(
				options.emailLookup,
				['findByEmail'],
				'Basic email lookup',
			);
		}

		if (options.credentials !== undefined) {
			requireAuthCapability<AuthCredentialVerifier>(
				options.credentials,
				['verifyCredentials'],
				'Basic credentials',
			);
		}

		if (!options.emailLookup && !options.credentials) {
			throw new TypeError('Basic authentication requires an email lookup or credential verifier.');
		}
	}

	private async persistRecovery(record: AuthUserRecord, hash: string): Promise<boolean> {
		try {
			return (await this.options.persistRecovery(record, hash)) === true;
		} catch (error) {
			if (error instanceof UnprocessableEntityError && error.message === 'mfa_invalid') {
				return false;
			}

			throw error;
		}
	}

	private async persistTotp(record: AuthUserRecord, step: number): Promise<boolean> {
		const persistence = requireAuthCapability<Required<Pick<BasicAuthGuardOptions, 'persistTotp'>>>(
			this.options,
			['persistTotp'],
			'Basic TOTP persistence',
		);

		try {
			return (await persistence.persistTotp(record, step)) === true;
		} catch (error) {
			if (error instanceof UnprocessableEntityError && error.message === 'mfa_invalid') {
				return false;
			}

			throw error;
		}
	}

	async authenticate(request: Request): Promise<AuthOutcome> {
		const outcome = await authenticateProof('basic', authorizationScheme(request) === 'basic', () =>
			this.resolveUser(request),
		);

		const events = this.options.authEvents;

		if (events && outcome.status !== 'absent') {
			if (outcome.status === 'authenticated') {
				events.recordBasic(request, 'success');
			} else if (outcome.status === 'invalid') {
				events.recordBasic(request, 'denied');
			} else {
				const rateLimited =
					outcome.error instanceof CredentialAdmissionError &&
					outcome.error.response.status === 429;

				events.recordBasic(request, rateLimited ? 'rate-limited' : 'unavailable');
			}
		}

		return outcome;
	}
	async resolve(request: Request): Promise<AuthUser | null> {
		return authUserFromOutcome(await this.authenticate(request));
	}
	private async resolveUser(request: Request): Promise<AuthUser | null> {
		const credentials = readBasicCredentials(request);

		if (!credentials) {
			return null;
		}

		let refund: (() => Promise<void>) | undefined;

		const refusal = await this.options.credentialAdmission?.(
			request,
			credentials.username,
			(release) => {
				refund = release;
			},
		);

		if (refusal) {
			throw new CredentialAdmissionError(refusal);
		}

		const record = this.options.emailLookup
			? await this.options.emailLookup.findByEmail(credentials.username)
			: null;

		if (record && !isAccountActive(record)) {
			return await this.rejectWithUniformCost(credentials.password);
		}

		if (record?.password) {
			if (!(await verifyPassword(credentials.password, record.password))) {
				return null;
			}

			const mfa = completePasswordLogin(
				record,
				{
					mfaCode: request.headers.get('x-mfa-code'),
				},
				this.options.mfaSecrets,
				this.options.tokenPepper,
			);

			if (!mfa.ok) {
				return null;
			}

			if (mfa.consumedTotpStep !== undefined) {
				if (!(await this.persistTotp(record, mfa.consumedTotpStep))) {
					return null;
				}
			}

			if (mfa.consumedRecoveryHash) {
				if (!(await this.persistRecovery(record, mfa.consumedRecoveryHash))) {
					return null;
				}
			}

			await refund?.();

			return {
				id: record.id,
				role: record.role,
				...(record.auth_version !== undefined ? { authVersion: record.auth_version } : {}),
				emailVerifiedAt: record.email_verified_at ?? null,
			};
		}

		if (this.options.credentials) {
			const user = await this.options.credentials.verifyCredentials(
				credentials.username,
				credentials.password,
			);

			if (!user || !isAuthUserActive(user)) {
				return null;
			}

			const userId =
				typeof user.id === 'number' ? user.id : typeof user.id === 'string' ? Number(user.id) : NaN;

			if (!Number.isSafeInteger(userId) || userId <= 0) {
				return null;
			}

			let record = this.options.emailLookup
				? await this.options.emailLookup.findByEmail(credentials.username)
				: null;

			if (!record) {
				record = await this.options.accounts.findByIdOrThrow(userId);
			}

			if (record.id !== userId) {
				return null;
			}

			const mfa = completePasswordLogin(
				record,
				{
					mfaCode: request.headers.get('x-mfa-code'),
				},
				this.options.mfaSecrets,
				this.options.tokenPepper,
			);

			if (!mfa.ok) {
				return null;
			}

			if (mfa.consumedTotpStep !== undefined) {
				if (!(await this.persistTotp(record, mfa.consumedTotpStep))) {
					return null;
				}
			}

			if (mfa.consumedRecoveryHash) {
				if (!(await this.persistRecovery(record, mfa.consumedRecoveryHash))) {
					return null;
				}
			}

			await refund?.();

			return user;
		}

		return await this.rejectWithUniformCost(credentials.password);
	}

	/** Spend a full password check before rejecting, so timing does not reveal accounts. */
	private async rejectWithUniformCost(password: string): Promise<null> {
		await verifyAccountPassword(password, null);

		return null;
	}
}

export type { BasicAuthGuardOptions };
export { BasicAuthGuard, CredentialAdmissionError };
