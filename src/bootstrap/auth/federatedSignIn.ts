import { randomBytes } from 'node:crypto';

import { revokeUserSessions } from '@getstrata/core/auth/oneTimeToken';
import { hashPassword } from '@getstrata/core/auth/password';
import { isUniqueConstraintError } from '@getstrata/core/database/errors';

import {
	authTimestamp,
	type createAccountAccess,
	establishedTenantId,
	runAuthTransaction,
} from './accountAccess';
import type { AccountDirectoryDefinition, AccountRecord } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	SsoLoginOutcome,
} from './accountFlows';
import { recordAuthEventAfterCommit } from './authEvents';
import {
	type createBrowserSessions,
	type EnterpriseLoginProof,
	redirectTo,
} from './browserSessions';
import { enterpriseIdentityBinding, type EnterpriseMechanism } from './enterpriseIdentity';
import { forgetPasskeys } from './passkeys';

export function createFederatedSignIn(
	context: Pick<AccountFlowContext, 'events' | 'pendingMfa' | 'workspace'> &
		AccountQueries<'directory' | 'emailColumns' | 'emailIdentifier'> &
		AccountSettings<'enterpriseConnection' | 'enterpriseSsoRequired' | 'registrationEnabled'>,
	{
		user: User,
		oneTimeToken: OneTimeToken,
	}: Pick<AccountDirectoryDefinition['models'], 'oneTimeToken' | 'user'>,
	{
		passkeys,
		mfa,
		tenantColumn,
	}: Pick<AccountDirectoryDefinition['schema'], 'mfa' | 'passkeys' | 'tenantColumn'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'recordSuccess' | 'runAuthWrite' | 'withAccount'
	>,
	sessions: Pick<ReturnType<typeof createBrowserSessions>, 'signInBrowserSession'>,
) {
	const { events, accounts, config } = context;

	/** Under the account lock: replace every credential of an unverified account, then verify it. */
	async function claimUnverifiedAccount(ports: AccountRequestPorts, record: AccountRecord) {
		const unusable = await hashPassword(randomBytes(18).toString('hex'));

		if (passkeys) {
			await forgetPasskeys(ports.database, record.id);
		}

		await ports.database
			.table(ports.database.model(User).definition.table)
			.where({ id: record.id })
			.update({
				password: unusable,
				email_verified_at: authTimestamp(ports),
				...(mfa
					? {
							mfa_enabled: false,
							mfa_secret: null,
							mfa_recovery_codes: null,
							mfa_last_totp_step: null,
						}
					: {}),
			});
		await ports.database
			.table(ports.database.model(OneTimeToken).definition.table)
			.where({ user_id: record.id })
			.delete();
		await revokeUserSessions(ports.database, record.id);

		return accounts.directory(ports).findByIdOrThrow(record.id);
	}

	async function finishSsoLogin(
		ports: AccountRequestPorts,
		request: Request,
		record: AccountRecord,
		mechanism: EnterpriseMechanism | 'github',
		proof?: EnterpriseLoginProof,
	): Promise<SsoLoginOutcome> {
		if (context.pendingMfa && record.mfa_enabled) {
			const response = redirectTo('/login/mfa');

			response.headers.append(
				'set-cookie',
				context.pendingMfa.setCookie(record.id, record.auth_version, proof?.scope),
			);
			events.record('login', 'challenge', mechanism);

			return { status: 'challenge', response };
		}

		const response = await sessions.signInBrowserSession(
			request,
			ports,
			record,
			!record.password,
			proof,
		);

		identity.recordSuccess(ports, 'login', mechanism);

		return { status: 'signed-in', response };
	}

	async function completeEnterpriseLogin(
		ports: AccountRequestPorts,
		request: Request,
		profile: {
			readonly email: string;
			readonly name: string;
			readonly providerScope?: string;
			readonly providerUserId?: string;
		},
		mechanism: EnterpriseMechanism,
	): Promise<SsoLoginOutcome> {
		const workspaceId = establishedTenantId(ports);

		const connection = config.enterpriseConnection(request, workspaceId, mechanism);

		if (
			!connection ||
			profile.providerScope !== connection.identityScope ||
			!profile.providerUserId
		) {
			events.record('login', 'denied', mechanism);

			return { status: 'denied' };
		}

		const { bindingKey, providerKey } = enterpriseIdentityBinding(
			workspaceId,
			mechanism,
			profile.providerScope,
			profile.providerUserId,
		);

		async function findBoundUser() {
			return identity.runAuthWrite(ports, bindingKey, async ({ database }) => {
				const [owner] = await database.execute<{ user_id: number }>({
					text: 'SELECT user_id FROM auth_external_identities WHERE binding_key = $1 AND workspace_id = $2',
					params: [bindingKey, workspaceId],
				});

				return owner?.user_id;
			});
		}

		let id = await findBoundUser();

		const email = profile.email.trim().toLowerCase();

		if (
			id === undefined &&
			config.registrationEnabled &&
			email.length <= 254 &&
			!/\p{Cc}/u.test(email) &&
			/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)
		) {
			try {
				id = await runAuthTransaction(ports, async (transaction) => {
					const userId = await identity.runAuthWrite(
						transaction,
						accounts.emailIdentifier(email),
						async (child) => {
							const user = await child.database.model(User).create(
								{
									name:
										profile.name
											.replace(/\p{Cc}/gu, '')
											.trim()
											.slice(0, 254) || email,
								},
								{
									...accounts.emailColumns(email),
									password: '',
									is_admin: false,
									email_verified_at: authTimestamp(child),
									...(tenantColumn ? { tenant_id: workspaceId } : {}),
								},
							);

							const userId = Number(user.get('id'));

							if (context.workspace) {
								await child.database.execute({
									text: "INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'member', 'invited')",
									params: [workspaceId, userId],
								});
							}

							return userId;
						},
					);

					await identity.runAuthWrite(transaction, bindingKey, ({ database }) =>
						database.execute({
							text: 'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, $3, $4)',
							params: [bindingKey, providerKey, workspaceId, userId],
						}),
					);

					return userId;
				});
			} catch (error) {
				if (!isUniqueConstraintError(error)) {
					throw error;
				}

				// The transaction rolled back. Only an unchanged binding may win a signup race.
				id = await findBoundUser();
			}
		}

		if (id === undefined) {
			events.record('login', 'denied', mechanism);

			return { status: 'not-provisioned' };
		}

		return identity.withAccount(ports, id, async (record, child) => {
			if (!record?.is_active) {
				events.record('login', 'denied', mechanism);

				return { status: 'denied' };
			}

			return finishSsoLogin(child, request, record, mechanism, {
				scope: connection.sessionScope,
				maxAgeSeconds: connection.sessionMaxAgeSeconds,
			});
		});
	}

	return {
		/**
		 * Signs in the account an identity provider vouched for: provisions it when registration
		 * is open and takes over an unverified one, whose earlier credentials all stop working.
		 */
		async completeSsoLogin(
			ports: AccountRequestPorts,
			request: Request,
			profile: {
				readonly email: string;
				readonly name: string;
				readonly providerScope?: string;
				readonly providerUserId?: string;
			},
			mechanism: 'saml' | 'github' | 'oidc',
		): Promise<SsoLoginOutcome> {
			if (mechanism !== 'github') {
				return completeEnterpriseLogin(ports, request, profile, mechanism);
			}

			if (config.enterpriseSsoRequired(ports.established.tenant.id)) {
				events.record('login', 'denied', 'github');

				return { status: 'denied' };
			}

			// GitHub's verified primary address is used by the GitHub social login flow.
			const email = profile.email.trim().toLowerCase();

			let found = await accounts.directory(ports).findByEmail(email);

			if (!found) {
				if (!config.registrationEnabled) {
					events.record('login', 'denied', mechanism);

					return { status: 'not-provisioned' };
				}

				const hashed = await hashPassword(randomBytes(18).toString('hex'));

				try {
					await identity.runAuthWrite(ports, accounts.emailIdentifier(email), async (child) => {
						await child.database.model(User).create(
							{ name: profile.name },
							{
								...accounts.emailColumns(email),
								password: hashed,
								is_admin: false,
								email_verified_at: authTimestamp(child),
								...(tenantColumn ? { tenant_id: establishedTenantId(child) } : {}),
							},
						);
					});
				} catch (error) {
					// Only a verified uniqueness race is neutral; transaction failures propagate.
					if (!isUniqueConstraintError(error)) {
						throw error;
					}
				}

				found = await accounts.directory(ports).findByEmail(email);
			}

			if (!found) {
				events.record('login', 'unavailable', mechanism);

				return { status: 'unavailable' };
			}

			return identity.withAccount(ports, found.id, async (locked, child) => {
				if (!locked?.is_active || locked.email !== email) {
					events.record('login', 'denied', mechanism);

					return { status: 'denied' } as const;
				}

				let record = locked;

				if (!record.email_verified_at) {
					// Nobody proved this address before: whoever registered it may not own it. The IdP
					// now has, so the IdP user takes the account over and every credential the earlier
					// party could hold stops working.
					record = await claimUnverifiedAccount(child, record);
					recordAuthEventAfterCommit(child.database, events, 'account-claim', 'success', mechanism);
				}

				return finishSsoLogin(child, request, record, mechanism);
			});
		},
	};
}
