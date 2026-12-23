import { randomBytes } from 'node:crypto';

import { verifyAccountPassword, verifyPassword } from '@getstrata/core/auth/password';
import {
	createPasswordConfirmCookie,
	createPasswordConfirmToken,
	hasFreshPasswordConfirmation,
	usesHeaderConfirmation,
} from '@getstrata/core/auth/passwordConfirmCookie';
import { hashApiToken, readApiToken } from '@getstrata/core/auth/tokenHash';
import { ValidationError } from '@getstrata/core/errors/http';

import {
	authTimestamp,
	type createAccountAccess,
	deferAuthEffect,
	establishedTenantId,
} from './accountAccess';
import type { AccountDirectoryDefinition, AccountRecord } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountPrincipal,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	Refused,
} from './accountFlows';
import { isPasswordProof } from './accountPassword';

export function createAccountCredentials(
	context: Pick<AccountFlowContext, 'roleAbilities' | 'session' | 'tokenTenant' | 'workspace'> &
		AccountQueries<'directory'> &
		AccountSettings<'passwordConfirmation' | 'tokenExpiryDays' | 'tokenPepper'>,
	{ apiToken: ApiToken }: Pick<AccountDirectoryDefinition['models'], 'apiToken'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'reserveCredential' | 'runAuthWrite' | 'withAccount'
	>,
) {
	const { accounts, config } = context;

	const pepper = config.tokenPepper;

	/** The abilities a new token may carry, or null without an active workspace membership. */
	async function tokenGrants(ports: AccountRequestPorts, record: AccountRecord) {
		return context.workspace
			? context.workspace.forIssuance(ports.database, ports.established.tenant.id, record)
			: context.roleAbilities(record.role);
	}

	async function createApiToken(
		ports: AccountRequestPorts,
		record: Pick<AccountRecord, 'id'>,
		token: {
			readonly name: string;
			readonly abilities: readonly string[];
			readonly expiresInDays?: number;
		},
	) {
		const expiryDays = config.tokenExpiryDays;

		if (!ApiToken || expiryDays === null) {
			throw new TypeError('API tokens require the token guard and its token model.');
		}

		const plain = `strp_${randomBytes(24).toString('hex')}`;

		const days = token.expiresInDays ?? expiryDays;

		if (!Number.isSafeInteger(days) || days < 1 || days > expiryDays) {
			throw new ValidationError('The token expiry exceeds the application limit.');
		}

		const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

		await identity.runAuthWrite(ports, record.id, async (child) => {
			await child.database.model(ApiToken).create({
				user_id: record.id,
				...(context.tokenTenant
					? { tenant_id: token.abilities.length ? establishedTenantId(child) : null }
					: {}),
				name: token.name,
				token_hash: hashApiToken(plain, pepper),
				abilities: JSON.stringify(token.abilities),
				expires_at: authTimestamp(child, expiresAt),
			});
		});

		return { token: plain, expiresAt };
	}

	return {
		createApiToken,
		/** Whether this application has the model and lifetime `createApiToken` needs. */
		issuesApiTokens: Boolean(ApiToken) && config.tokenExpiryDays !== null,
		tokenGrants,
		methods: {
			/**
			 * Confirms the signed-in account's password for sensitive actions: the returned cookie is
			 * bound to the account's current epoch.
			 */
			async confirmPassword(
				ports: AccountRequestPorts,
				request: Request,
				user: AccountPrincipal,
				password: string,
			): Promise<
				| Refused
				| { readonly status: 'changed' }
				| { readonly status: 'incorrect' }
				| { readonly status: 'confirmed'; readonly setCookie: string }
				| { readonly status: 'issued'; readonly confirmation: string; readonly expiresAt: Date }
			> {
				return identity.withAccount(ports, Number(user.id), async (record, child) => {
					if (!record?.is_active || record.auth_version !== user.authVersion) {
						return { status: 'changed' } as const;
					}

					const { refused, refund } = await identity.reserveCredential(request, record.email);

					if (refused) {
						return { status: 'refused', response: refused } as const;
					}

					if (
						!record.password ||
						!isPasswordProof(password) ||
						!(await verifyPassword(password, record.password))
					) {
						return { status: 'incorrect' } as const;
					}

					await deferAuthEffect(child, refund);

					const proof = [
						Number(user.id),
						record.auth_version,
						config.passwordConfirmation,
						request,
					] as const;

					return usesHeaderConfirmation()
						? ({ status: 'issued', ...createPasswordConfirmToken(...proof) } as const)
						: ({ status: 'confirmed', setCookie: createPasswordConfirmCookie(...proof) } as const);
				});
			},

			/**
			 * Lists, and optionally revokes, the signed-in account's devices and personal tokens after
			 * a fresh password proof.
			 */
			async manageCredentials(
				ports: AccountRequestPorts,
				request: Request,
				user: AccountPrincipal,
				command: {
					readonly password?: string;
					readonly device?: string;
					readonly tokenId?: number;
				},
			): Promise<
				| Refused
				| { readonly status: 'unconfirmed' }
				| {
						readonly status: 'managed';
						readonly devices?: readonly Record<string, unknown>[];
						readonly tokens?: readonly {
							token: string;
							name: unknown;
							lastUsedAt: unknown;
							expiresAt: unknown;
							abilities: string[];
							workspaceId?: number | null;
						}[];
				  }
			> {
				const userId = Number(user.id);

				const { email } = await accounts.directory(ports).findByIdOrThrow(userId);

				const { refused, refund } = await identity.reserveCredential(request, email ?? null);

				if (refused) {
					return { status: 'refused', response: refused };
				}

				return identity.withAccount(ports, userId, async (account, child) => {
					if (
						!account?.is_active ||
						account.id !== userId ||
						account.auth_version !== user.authVersion ||
						!(
							(context.session &&
								hasFreshPasswordConfirmation(
									request,
									userId,
									user.authVersion,
									config.passwordConfirmation,
								)) ||
							(isPasswordProof(command.password) &&
								(await verifyAccountPassword(command.password, account.password)))
						)
					) {
						return { status: 'unconfirmed' } as const;
					}

					await deferAuthEffect(child, refund);

					let devices: readonly Record<string, unknown>[] | undefined;

					if (context.session) {
						const store = context.session(child).store;

						if (command.device) {
							await store.revokeDevice(userId, command.device);
						}

						devices = (await store.devices(userId, request)).map((item) => ({
							...item,
							device: `device:${item.device}`,
						}));
					}

					if (!ApiToken) {
						return { status: 'managed', devices } as const;
					}

					const tokens = child.database.model(ApiToken);

					const scope = { user_id: userId };

					if (command.tokenId) {
						await child.database
							.table(tokens.definition.table)
							.where({ ...scope, id: command.tokenId })
							.delete();
					}

					const personal = await tokens.where(scope).get();

					return {
						status: 'managed',
						devices,
						tokens: personal.map((item) => ({
							token: `token:${item.get('id')}`,
							name: item.get('name'),
							abilities: readApiToken(item)?.abilities ?? [],
							...(context.tokenTenant ? { workspaceId: item.get('tenant_id') } : {}),
							lastUsedAt: item.get('last_used_at'),
							expiresAt: item.get('expires_at'),
						})),
					} as const;
				});
			},

			/** Revokes the request's bearer token, if it used one. */
			async revokeBearerToken(ports: AccountRequestPorts, user: AccountPrincipal | null) {
				if (!ApiToken || user?.tokenId === undefined) {
					return;
				}

				const tokenId = user.tokenId;

				const userId = Number(user.id);

				await identity.runAuthWrite(ports, userId, async (child) => {
					await child.database
						.table(child.database.model(ApiToken).definition.table)
						.where({ id: tokenId, user_id: userId })
						.delete();
				});
			},
		},
	};
}
