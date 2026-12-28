import type { AuthEmailLookup } from '../contracts/authUserDirectory';
import type { MfaSecretCodec } from '../crypto/mfaSecret';
import { UnprocessableEntityError } from '../errors/http';
import { authorizationScheme, readBasicCredentials } from '../http/statelessAuth';
import type { CredentialAdmission } from '../http/throttleMiddleware';
import type { AuthEvents } from '../security/securityEvents';

import type { AuthUser } from './authContext';
import { authenticateProof, type AuthOutcome, authUserFromOutcome } from './authOutcome';
import type { AuthGuard } from './guard';
import { verifyAccountPassword } from './password';
import { completePasswordLogin, persistConsumedFactor, type WithAccountRow } from './passwordLogin';

interface BasicAuthGuardOptions {
	readonly emailLookup: AuthEmailLookup;
	readonly mfaSecrets: MfaSecretCodec;
	readonly tokenPepper?: string;
	readonly credentialAdmission?: CredentialAdmission;
	readonly authEvents?: AuthEvents;
	readonly withAccount: WithAccountRow;
}

class CredentialAdmissionError extends Error {
	constructor(readonly response: Response) {
		super('Credential admission refused.');
	}
}

class BasicAuthGuard implements AuthGuard {
	readonly schemes = Object.freeze(['basic']);

	constructor(private readonly options: BasicAuthGuardOptions) {}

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

	/**
	 * Every address takes one lookup and one password verification, whether or not it belongs to
	 * an account that may sign in. The attempt is given back once the whole proof is accepted.
	 */
	private async resolveUser(request: Request): Promise<AuthUser | null> {
		const { emailLookup, mfaSecrets, tokenPepper, credentialAdmission, withAccount } = this.options;

		const credentials = readBasicCredentials(request);

		if (!credentials) {
			return null;
		}

		let refund: (() => Promise<void>) | undefined;

		const refusal = await credentialAdmission?.(request, credentials.username, (release) => {
			refund = release;
		});

		if (refusal) {
			throw new CredentialAdmissionError(refusal);
		}

		const record = await emailLookup.findByEmail(credentials.username);

		if (!(await verifyAccountPassword(credentials.password, record?.password)) || !record) {
			return null;
		}

		const proof = completePasswordLogin(
			record,
			{ mfaCode: request.headers.get('x-mfa-code') },
			mfaSecrets,
			tokenPepper,
		);

		if (!proof.ok) {
			return null;
		}

		try {
			await persistConsumedFactor(withAccount, record, proof);
		} catch (error) {
			if (error instanceof UnprocessableEntityError && error.code === 'mfa_invalid') {
				return null;
			}

			throw error;
		}

		await refund?.();

		return {
			id: record.id,
			role: record.role,
			isActive: true,
			authVersion: record.auth_version,
			emailVerifiedAt: record.email_verified_at ?? null,
		};
	}
}

export type { BasicAuthGuardOptions };
export { BasicAuthGuard, CredentialAdmissionError };
