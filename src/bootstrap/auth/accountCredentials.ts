import { randomBytes } from 'node:crypto';

import { verifyAccountPassword, verifyPassword } from '#core/auth/password';
import {
	createPasswordConfirmCookie,
	createPasswordConfirmToken,
	hasFreshPasswordConfirmation,
	usesHeaderConfirmation,
} from '#core/auth/passwordConfirmCookie';
import { hashApiToken, readApiToken } from '#core/auth/tokenHash';
import { ValidationError } from '#core/errors/http';

import { type createAccountAccess, establishedWorkspaceId } from './accountAccess';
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
	context: Pick<AccountFlowContext, 'roleAbilities' | 'session' | 'tokenWorkspace' | 'workspace'> &
		AccountQueries<'directory'> &
		AccountSettings<'passwordConfirmation' | 'tokenExpiryDays' | 'tokenPepper'>,
	{ apiToken: ApiToken }: Pick<AccountDirectoryDefinition['models'], 'apiToken'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		'runAuthWrite' | 'withAttempt' | 'withPrincipal'
	>,
) {
	const { accounts, config } = context;

	const pepper = config.tokenPepper;

	/** The abilities a new token may carry, or null without an active workspace membership. */
	async function tokenGrants(ports: AccountRequestPorts, record: AccountRecord) {
		return context.workspace
			? context.workspace.forIssuance(ports.database, ports.established.workspace.id, record)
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

		if (expiryDays === null) {
			throw new TypeError('API tokens require the token guard.');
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
				...(context.tokenWorkspace
					? { workspace_id: token.abilities.length ? establishedWorkspaceId(child) : null }
					: {}),
				name: token.name,
				token_hash: hashApiToken(plain, pepper),
				abilities: JSON.stringify(token.abilities),
				expires_at: expiresAt.toISOString(),
			});
		});

		return { token: plain, expiresAt };
	}

	return {
		createApiToken,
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
				| { readonly status: 'incorrect' }
				| { readonly status: 'confirmed'; readonly setCookie: string }
				| { readonly status: 'issued'; readonly confirmation: string; readonly expiresAt: Date }
			> {
				return identity.withPrincipal(ports, user, (record, child) =>
					identity.withAttempt(request, record.email, async (refund) => {
						if (
							!record.password ||
							!isPasswordProof(password) ||
							!(await verifyPassword(password, record.password))
						) {
							return { status: 'incorrect' } as const;
						}

						await refund(child);

						const proof = [
							user.id,
							record.auth_version,
							config.passwordConfirmation,
							request,
						] as const;

						return usesHeaderConfirmation()
							? ({ status: 'issued', ...createPasswordConfirmToken(...proof) } as const)
							: ({
									status: 'confirmed',
									setCookie: createPasswordConfirmCookie(...proof),
								} as const);
					}),
				);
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
				| { readonly status: 'incorrect' }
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
				const userId = user.id;

				const { email } = await accounts.directory(ports).findByIdOrThrow(userId);

				return identity.withAttempt(request, email ?? null, (refund) =>
					identity.withPrincipal(ports, user, async (account, child) => {
						const fresh =
							context.session !== undefined &&
							hasFreshPasswordConfirmation(
								request,
								userId,
								user.authVersion,
								config.passwordConfirmation,
							);

						if (!fresh) {
							if (command.password === undefined) {
								return { status: 'unconfirmed' } as const;
							}

							if (
								!isPasswordProof(command.password) ||
								!(await verifyAccountPassword(command.password, account.password))
							) {
								return { status: 'incorrect' } as const;
							}
						}

						await refund(child);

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

						if (config.tokenExpiryDays === null) {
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
								...(context.tokenWorkspace ? { workspaceId: item.get('workspace_id') } : {}),
								lastUsedAt: item.get('last_used_at'),
								expiresAt: item.get('expires_at'),
							})),
						} as const;
					}),
				);
			},

			/** Revokes the request's bearer token, if it used one. */
			async revokeBearerToken(ports: AccountRequestPorts, user: AccountPrincipal | null) {
				if (user?.tokenId === undefined) {
					return;
				}

				const tokenId = user.tokenId;

				const userId = user.id;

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
