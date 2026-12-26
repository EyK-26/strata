import { revokeUserSessions } from '#core/auth/oneTimeToken';

import { authTimestamp } from './accountAccess';
import type { AccountDirectoryDefinition } from './accountDirectory';
import type { AccountRequestPorts } from './accountFlows';
import { forgetPasskeys } from './passkeys';

/**
 * Under the account lock: a new password, after which no earlier session, passkey or mailed link
 * works. An unverified account becomes verified: its address has just been proven. An
 * authenticator stays.
 */
export async function replaceCredentials(
	ports: AccountRequestPorts,
	User: AccountDirectoryDefinition['models']['user'],
	{ passkeys }: Pick<AccountDirectoryDefinition['schema'], 'passkeys'>,
	userId: number,
	password: string,
): Promise<void> {
	const user = await ports.database
		.model(User)
		.where({ id: userId })
		.lockForUpdate()
		.findOrFail(userId);

	user.set('password', password);

	if (!user.get('email_verified_at')) {
		user.set('email_verified_at', authTimestamp(ports));
	}

	if (passkeys) {
		await forgetPasskeys(ports.database, userId);
	}

	await user.save();
	await revokeUserSessions(ports.database, userId);
}
