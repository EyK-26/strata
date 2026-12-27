import {
	completePasswordLogin,
	persistAcceptedTotpStep,
	persistConsumedRecoveryHash,
} from '#core/auth/passwordLogin';
import type { SelectedSession } from '#core/contracts/persistence';
import type { AuthEvents } from '#core/security/securityEvents';

import { findOpenInvitation } from '../membershipService';

import type { AccountRecord } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
} from './accountFlows';
import { authenticatePasswordAccount, withLoginAccount } from './accountWorkflows';
import { recordAuthEventAfterCommit } from './authEvents';

/** Verifies the password prepared before the lock; absent when no password was given. */
type Verification = ((currentHash: string | null | undefined) => boolean) | undefined;

function withAuthDatabase<P extends AccountRequestPorts>(ports: P, database: SelectedSession): P {
	return { ...ports, database };
}

export function runAuthTransaction<T>(
	ports: AccountRequestPorts,
	work: (child: AccountRequestPorts) => T | Promise<T>,
): Promise<T> {
	return ports.database.transaction((database) => work(withAuthDatabase(ports, database)));
}

export function authTimestamp(ports: AccountRequestPorts, value = new Date()): string {
	return ports.database.dialect.timestampValue(value);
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

export function establishedTenantId(ports: AccountRequestPorts): number {
	const id = ports.established.tenant?.id;

	if (!Number.isSafeInteger(id) || id <= 0) {
		throw new Error('Established tenant identity is required.');
	}

	return id;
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

	function recordAuthRefusal(refusal: Response, mechanism: 'password' | 'mfa' | 'passkey') {
		events.record('login', refusal.status === 429 ? 'rate-limited' : 'unavailable', mechanism);
	}

	async function reserveCredential(request: Request, account: string | null | undefined) {
		let refund: () => Promise<void> = async () => {};

		const refused = await context.credentialAdmission(request, account, (release) => {
			refund = release;
		});

		return { refused, refund };
	}

	function recordSuccess(
		ports: AccountRequestPorts,
		action: Parameters<AuthEvents['record']>[0],
		mechanism: Parameters<AuthEvents['record']>[2],
	) {
		recordAuthEventAfterCommit(ports.database, events, action, 'success', mechanism);
	}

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
		const tenantId = establishedTenantId(ports);

		return runAuthWrite(ports, idOrLookup, ({ database }) =>
			findOpenInvitation(database, tenantId, idOrLookup),
		);
	}

	async function persistTotp(
		ports: AccountRequestPorts,
		userId: number,
		currentSecret: string | null | undefined,
		consumedStep: number | undefined,
	) {
		await runAuthWrite(ports, userId, async (child) => {
			await persistAcceptedTotpStep(child.database, userId, currentSecret, consumedStep);
		});
	}

	async function persistRecovery(
		ports: AccountRequestPorts,
		userId: number,
		currentRaw: string | null | undefined,
		consumedHash: string | undefined,
	) {
		await runAuthWrite(ports, userId, async (child) => {
			await persistConsumedRecoveryHash(child.database, userId, currentRaw, consumedHash);
		});
	}

	/** Verifies the password (prepared before the lock) and the second factor of a locked account. */
	function authenticatePassword(
		ports: AccountRequestPorts,
		record: AccountRecord | null,
		password: string,
		mfaCode: string | undefined,
		verification: Verification,
	) {
		return authenticatePasswordAccount(
			record,
			password,
			mfaCode,
			context.mfaSecrets,
			(account, hash) => persistRecovery(ports, account.id, account.mfa_recovery_codes, hash),
			{
				tokenPepper: pepper,
				verification,
				persistTotp: (account, step) => persistTotp(ports, account.id, account.mfa_secret, step),
			},
		);
	}

	/**
	 * Looks the account up by email, verifies the password before taking the lock, then runs
	 * `work` under the account lock. A missing account takes the same reads and lock.
	 */
	function withPasswordAccount<P extends AccountRequestPorts, T>(
		ports: P,
		email: string,
		password: string,
		work: (record: AccountRecord | null, child: P, verification: Verification) => Promise<T>,
	): Promise<T> {
		return withLoginAccount(
			ports,
			email,
			(selected) => accounts.directory(selected),
			(selected, id, locked) => withAccount(selected, id, locked),
			work,
			password,
		);
	}

	/** The second factor of an account another credential already proved. Persist it after. */
	function checkSecondFactor(record: AccountRecord, mfaCode: string | undefined) {
		return completePasswordLogin(record, { mfaCode }, context.mfaSecrets, pepper);
	}

	async function persistSecondFactor(
		ports: AccountRequestPorts,
		record: AccountRecord,
		result: { consumedRecoveryHash?: string; consumedTotpStep?: number },
	) {
		await persistRecovery(ports, record.id, record.mfa_recovery_codes, result.consumedRecoveryHash);
		await persistTotp(ports, record.id, record.mfa_secret, result.consumedTotpStep);
	}

	return {
		withAccount,
		recordAuthRefusal,
		reserveCredential,
		recordSuccess,
		runAuthWrite,
		openInvitation,
		persistTotp,
		persistRecovery,
		authenticatePassword,
		withPasswordAccount,
		checkSecondFactor,
		persistSecondFactor,
	};
}
