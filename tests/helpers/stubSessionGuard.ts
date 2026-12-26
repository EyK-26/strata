import type { AuthUser } from '#core/auth/authContext';
import { authenticateProof } from '#core/auth/authOutcome';
import type { AuthGuard } from '#core/auth/guard';

/** A session guard that trusts `read`, for tests of how mechanisms are composed. */
export function stubSessionGuard(read: () => AuthUser | null): AuthGuard {
	return {
		schemes: [''],
		authenticate: () =>
			authenticateProof(
				'session',
				() => true,
				async () => read(),
			),
	};
}
