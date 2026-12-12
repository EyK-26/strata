/** Compiled against source and packed package exports; not executed. */
import {
	generateOneTimeToken,
	hashOneTimeToken,
} from '@getstrata/core/auth/oneTimeToken';
import { hashApiToken, resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import { hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';

export function tokenPepperContract(): void {
	const pepper = resolveTokenPepper({ TOKEN_HASH_PEPPER: 'application-owned-pepper' });

	const digest: string = hashApiToken('token', pepper);

	hashRecoveryCode('recovery', pepper);
	hashOneTimeToken(generateOneTimeToken(pepper).plain, pepper);
	// @ts-expect-error Hashing cannot implicitly read the process environment.
	hashApiToken('token');
	// @ts-expect-error Secret resolution requires the owning environment.
	resolveTokenPepper();
	// @ts-expect-error One-time token issuance requires the captured pepper.
	generateOneTimeToken();
	// @ts-expect-error Recovery hashes require the captured pepper.
	hashRecoveryCode('recovery');
	void digest;
}
