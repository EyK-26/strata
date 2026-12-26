import { isUniqueConstraintError } from '#core/database/errors';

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
import { replaceCredentials } from './replaceCredentials';

/**
 * The stored password of an account only an identity provider can sign in: password login and
 * password confirmation refuse it, and signing in through the provider confirms it instead.
 */
const NO_PASSWORD = '';

export function createFederatedSignIn(
	context: Pick<AccountFlowContext, 'events' | 'pendingMfa' | 'workspace'> &
		AccountQueries<'directory' | 'emailColumns' | 'emailIdentifier'> &
		AccountSettings<'enterpriseConnection' | 'enterpriseSsoRequired' | 'registrationEnabled'>,
	{ user: User }: Pick<AccountDirectoryDefinition['models'], 'user'>,
	{
		passkeys,
		tenantColumn,
	}: Pick<AccountDirectoryDefinition['schema'], 'passkeys' | 'tenantColumn'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'openInvitation' | 'recordSuccess' | 'runAuthWrite' | 'withAccount'
	>,
	sessions: Pick<ReturnType<typeof createBrowserSessions>, 'signInBrowserSession'>,
) {
	const { events, accounts, config } = context;

	/** Whether a first sign-in creates the account: always, or only for an address invited here. */
	const provisions = async (ports: AccountRequestPorts, email: string) =>
		config.registrationEnabled ||
		(Boolean(context.workspace) &&
			(await identity.openInvitation(ports, accounts.emailIdentifier(email))) !== undefined);

	/** Under the account lock: verify an unverified account and end its password and sessions. */
	async function claimUnverifiedAccount(ports: AccountRequestPorts, record: AccountRecord) {
		await replaceCredentials(ports, User, { passkeys }, record.id, NO_PASSWORD);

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
			email.length <= 254 &&
			!/\p{Cc}/u.test(email) &&
			/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) &&
			(await provisions(ports, email))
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
									password: NO_PASSWORD,
									is_admin: false,
									email_verified_at: authTimestamp(child),
									...(tenantColumn ? { tenant_id: workspaceId } : {}),
								},
							);

							const userId = Number(user.get('id'));

							// Closed sign-up leaves the invitation to grant membership, or be revoked.
							if (context.workspace && config.registrationEnabled) {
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
		 * is open or the address is invited, and takes over an unverified one, whose password, passkeys and
		 * sessions stop working. An authenticator is still asked for.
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
				if (!(await provisions(ports, email))) {
					events.record('login', 'denied', mechanism);

					return { status: 'not-provisioned' };
				}

				try {
					await identity.runAuthWrite(ports, accounts.emailIdentifier(email), async (child) => {
						await child.database.model(User).create(
							{ name: profile.name },
							{
								...accounts.emailColumns(email),
								password: NO_PASSWORD,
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
					// Nobody proved this address before; the IdP now has, so its user takes the account
					// over. An authenticator stays.
					record = await claimUnverifiedAccount(child, record);
					recordAuthEventAfterCommit(child.database, events, 'account-claim', 'success', mechanism);
				}

				return finishSsoLogin(child, request, record, mechanism);
			});
		},
	};
}
