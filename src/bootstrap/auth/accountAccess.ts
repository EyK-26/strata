import {
	completePasswordLogin,
	type PasswordLoginResult,
	persistConsumedFactor,
	preparePasswordVerification,
} from '#core/auth/passwordLogin';
import type { SelectedSession } from '#core/contracts/persistence';
import { isUniqueConstraintError } from '#core/database/errors';
import { ConflictError } from '#core/errors/http';
import type { AuthEvents } from '#core/security/securityEvents';

import { findOpenInvitation } from '../membershipService';

import type { AccountRecord } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountPrincipal,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	Refused,
} from './accountFlows';
import { recordAuthEventAfterCommit } from './authEvents';

/** Whether the password that was verified before the lock is still the account's. */
type Verification = Awaited<ReturnType<typeof preparePasswordVerification>>;

/**
 * Lock target for a login whose email matches no account: the largest 32-bit id, valid for every
 * supported key type. Even if a row has this id, the email recheck hands the operation `null`.
 */
export const MISSING_ACCOUNT_LOCK_ID = 2_147_483_647;

function withAuthDatabase<P extends AccountRequestPorts>(ports: P, database: SelectedSession): P {
	return { ...ports, database };
}

/** The refusal of an action whose account is no longer the one that signed in. */
export function accountChanged(): ConflictError {
	return new ConflictError('Account changed. Sign in again.');
}

export function runAuthTransaction<T>(
	ports: AccountRequestPorts,
	work: (child: AccountRequestPorts) => T | Promise<T>,
): Promise<T> {
	return ports.database.transaction((database) => work(withAuthDatabase(ports, database)));
}

export async function deferAuthEffect(
	ports: AccountRequestPorts,
	work: () => void | Promise<void>,
): Promise<void> {
	if ('afterCommit' in ports.database) {
		ports.database.afterCommit(work);
	} else {
		await work();
	}
}

export function establishedWorkspaceId(ports: AccountRequestPorts): number {
	const id = ports.established.workspace?.id;

	if (!Number.isSafeInteger(id) || id <= 0) {
		throw new Error('Established workspace identity is required.');
	}

	return id;
}

/**
 * Whether an account's write failed because its address is taken: the address then has an
 * account once the write is rolled back. Any other failure is the caller's to throw.
 */
export async function addressTaken(
	{ accounts }: AccountQueries<'directory'>,
	ports: AccountRequestPorts,
	email: string,
	error: unknown,
): Promise<boolean> {
	return (
		isUniqueConstraintError(error) && (await accounts.directory(ports).findByEmail(email)) !== null
	);
}

export function createAccountAccess(
	context: Pick<AccountFlowContext, 'credentialAdmission' | 'events' | 'mfaSecrets'> &
		AccountQueries<
			'directory' | 'emailIdentifier' | 'runWithLockedAuthUser' | 'withAuthIdentifier'
		> &
		AccountSettings<'tokenPepper'>,
) {
	const { events, accounts, config } = context;

	const pepper = config.tokenPepper;

	/** Runs `work` under the account's row lock, with ports of the same shape bound to it. */
	function withAccount<P extends AccountRequestPorts, T>(
		ports: P,
		id: number,
		work: (record: AccountRecord | null, child: P) => Promise<T>,
	): Promise<T> {
		return accounts.runWithLockedAuthUser(ports, id, (record, child) =>
			work(record, withAuthDatabase(ports, child.database)),
		);
	}

	/**
	 * Runs `work` under the lock of the signed-in account, while it is active and in the
	 * credential epoch the principal signed in with.
	 */
	function withPrincipal<P extends AccountRequestPorts, T>(
		ports: P,
		user: AccountPrincipal,
		work: (record: AccountRecord, child: P) => Promise<T>,
	): Promise<T> {
		return withAccount(ports, user.id, async (record, child) => {
			if (!record?.is_active || record.auth_version !== user.authVersion) {
				throw accountChanged();
			}

			return work(record, child);
		});
	}

	/**
	 * Counts an attempt against the account's address and runs `work`. The attempt stays counted
	 * unless `work` calls `refund` with the ports whose commit gives it back.
	 */
	async function withAttempt<T>(
		request: Request,
		account: string | null | undefined,
		work: (refund: (ports: AccountRequestPorts) => Promise<void>) => Promise<T>,
		options: {
			readonly purpose?: Parameters<AccountFlowContext['credentialAdmission']>[3];
			/** Sign-ins record a refused attempt as an event of this mechanism. */
			readonly signIn?: 'password' | 'mfa' | 'passkey';
		} = {},
	): Promise<T | Refused> {
		let release: () => Promise<void> = async () => {};

		const response = await context.credentialAdmission(
			request,
			account,
			(reserved) => {
				release = reserved;
			},
			options.purpose,
		);

		if (!response) {
			return work((ports) => deferAuthEffect(ports, release));
		}

		if (options.signIn) {
			events.record(
				'login',
				response.status === 429 ? 'rate-limited' : 'unavailable',
				options.signIn,
			);
		}

		return { status: 'refused', response };
	}

	function recordSuccess(
		ports: AccountRequestPorts,
		action: Parameters<AuthEvents['record']>[0],
		mechanism: Parameters<AuthEvents['record']>[2],
	) {
		recordAuthEventAfterCommit(ports.database, events, action, 'success', mechanism);
	}

	/** Runs `work` in a transaction that sees the rows of one account, address or token alone. */
	function runAuthWrite<T>(
		ports: AccountRequestPorts,
		identifier: string | number,
		work: (child: AccountRequestPorts) => Promise<T>,
	): Promise<T> {
		return accounts.withAuthIdentifier(ports, identifier, (database) =>
			work(withAuthDatabase(ports, database)),
		);
	}

	/** The stored address of the workspace's open invitation with this id or email lookup. */
	function openInvitation(ports: AccountRequestPorts, idOrLookup: string) {
		const workspaceId = establishedWorkspaceId(ports);

		return runAuthWrite(ports, idOrLookup, ({ database }) =>
			findOpenInvitation(database, workspaceId, idOrLookup),
		);
	}

	/** The second factor of an account whose first one is proven. Persist it after. */
	function checkSecondFactor(record: AccountRecord, mfaCode: string | undefined) {
		return completePasswordLogin(record, { mfaCode }, context.mfaSecrets, pepper);
	}

	/** Spends the code an accepted second factor consumed, or throws when it was spent meanwhile. */
	function persistSecondFactor(
		ports: AccountRequestPorts,
		record: AccountRecord,
		proof: Parameters<typeof persistConsumedFactor>[2],
	) {
		return persistConsumedFactor(
			(id, write) => accounts.withAuthIdentifier(ports, id, write),
			record,
			proof,
		);
	}

	/** Verifies the password and the second factor of a locked account. */
	async function authenticatePassword(
		ports: AccountRequestPorts,
		record: AccountRecord | null,
		mfaCode: string | undefined,
		verification: Verification,
	): Promise<
		{ ok: false; error: 'invalid_credentials' } | (PasswordLoginResult & { user: AccountRecord })
	> {
		if (!record || !verification(record.password)) {
			return { ok: false, error: 'invalid_credentials' };
		}

		const result = checkSecondFactor(record, mfaCode);

		if (result.ok) {
			await persistSecondFactor(ports, record, result);
		}

		return { ...result, user: record };
	}

	/**
	 * Looks the account up by email, verifies the password before taking the lock, then runs
	 * `work` under the account lock. A missing account takes the same reads, hash and lock (on an
	 * id no account uses).
	 */
	async function withPasswordAccount<P extends AccountRequestPorts, T>(
		ports: P,
		email: string,
		password: string,
		work: (record: AccountRecord | null, child: P, verification: Verification) => Promise<T>,
	): Promise<T> {
		const candidate = await accounts.directory(ports).findByEmail(email);

		const verification = await preparePasswordVerification(password, candidate?.password);

		return withAccount(ports, candidate?.id ?? MISSING_ACCOUNT_LOCK_ID, (record, child) =>
			work(
				candidate && record?.email === email.trim().toLowerCase() ? record : null,
				child,
				verification,
			),
		);
	}

	return {
		withAccount,
		withPrincipal,
		withAttempt,
		recordSuccess,
		runAuthWrite,
		openInvitation,
		authenticatePassword,
		withPasswordAccount,
		checkSecondFactor,
		persistSecondFactor,
	};
}
