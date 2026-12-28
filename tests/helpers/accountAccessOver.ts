import { createAccountAccess } from '../../src/bootstrap/auth/accountAccess';

/**
 * The real account lock and principal check over a record the case decides, with what else the
 * flows under test take from account access.
 */
export function accountAccessOver(
	record: () => unknown,
	context: Record<string, unknown> = {},
): ReturnType<typeof createAccountAccess> {
	return createAccountAccess({
		accounts: {
			runWithLockedAuthUser: async (
				ports: unknown,
				_id: number,
				work: (record: unknown, child: unknown) => unknown,
			) => work(record(), ports),
		},
		config: { tokenPepper: 'pepper' },
		...context,
	} as never);
}
