import type { AuthUserDirectory } from '#core/contracts/authUserDirectory';

/** A directory that knows no account and no token, but for the lookups a test gives. */
export function authDirectory(lookups: Partial<AuthUserDirectory> = {}): AuthUserDirectory {
	return {
		findByEmail: async () => null,
		findByIdOrThrow: async () => {
			throw new Error('Unexpected account lookup.');
		},
		resolveUserFromToken: async () => null,
		...lookups,
	};
}

/** The account writes of a guard whose sign-ins consume no second factor. */
export const noAccountWrites = async () => {
	throw new Error('Unexpected account write.');
};
