import { refusalResponse } from '@getstrata/core/http/response';

import { type createAccountAccess, deferAuthEffect } from './accountAccess';
import type { createAccountCredentials } from './accountCredentials';
import type { AccountRecord } from './accountDirectory';
import type {
	AccountFlowContext,
	AccountQueries,
	AccountRequestPorts,
	AccountSettings,
	PasswordLoginDenial,
	Refused,
} from './accountFlows';
import { isPasswordProof } from './accountPassword';
import { grantTokenAbilities } from './accountWorkflows';
import { type createBrowserSessions, redirectTo } from './browserSessions';

type LoginCredentials = {
	readonly email: string;
	readonly password: string;
	readonly mfa_code?: string;
};

export function createPasswordSignIn(
	context: Pick<AccountFlowContext, 'events' | 'pendingMfa'> &
		AccountQueries<'directory'> &
		AccountSettings<'enterpriseSession' | 'enterpriseSsoRequired'>,
	identity: Pick<
		ReturnType<typeof createAccountAccess>,
		| 'authenticatePassword'
		| 'checkSecondFactor'
		| 'persistRecovery'
		| 'persistTotp'
		| 'recordAuthRefusal'
		| 'recordSuccess'
		| 'reserveCredential'
		| 'withAccount'
		| 'withPasswordAccount'
	>,
	sessions: Pick<
		ReturnType<typeof createBrowserSessions>,
		'pendingMfa' | 'requestedLoginDestination' | 'signInBrowserSession' | 'startSession'
	>,
	tokens: Pick<ReturnType<typeof createAccountCredentials>, 'createApiToken' | 'tokenGrants'>,
) {
	const { events, accounts, config } = context;

	async function passwordLogin<T, D>(
		ports: AccountRequestPorts,
		request: Request,
		credentials: LoginCredentials,
		complete: (
			record: AccountRecord,
			child: AccountRequestPorts,
			refund: () => Promise<void>,
		) => Promise<T>,
		onDenied: (
			denial: PasswordLoginDenial,
			record: AccountRecord | null,
			child: AccountRequestPorts,
			refund: () => Promise<void>,
		) => Promise<D>,
	): Promise<Refused | D | T> {
		if (config.enterpriseSsoRequired(ports.established.tenant.id)) {
			events.record('login', 'denied', 'password');

			return {
				status: 'refused',
				response: refusalResponse(
					403,
					'Enterprise sign-in is required.',
					'enterprise_sign_in_required',
				),
			};
		}

		const { email, password, mfa_code } = credentials;

		const { refused, refund } = await identity.reserveCredential(request, email);

		if (refused) {
			identity.recordAuthRefusal(refused, 'password');

			return { status: 'refused', response: refused };
		}

		if (!isPasswordProof(password)) {
			return onDenied({ status: 'denied', error: 'invalid_credentials' }, null, ports, refund);
		}

		return identity.withPasswordAccount(
			ports,
			email,
			password,
			async (candidate, child, verification) => {
				const result = await identity.authenticatePassword(
					child,
					candidate,
					password,
					mfa_code,
					verification,
				);

				if (!result.ok) {
					return onDenied(
						{ status: 'denied', error: result.error },
						'user' in result ? result.user : null,
						child,
						refund,
					);
				}

				return complete(result.user, child, refund);
			},
		);
	}

	/** JSON logins: a challenge refunds the attempt; every other denial keeps it. */
	async function deniedLogin(
		denial: PasswordLoginDenial,
		child: AccountRequestPorts,
		refund: () => Promise<void>,
	): Promise<PasswordLoginDenial> {
		const challenged = denial.error === 'mfa_required';

		events.record('login', challenged ? 'challenge' : 'denied', 'password');

		if (challenged) {
			await deferAuthEffect(child, refund);
		}

		return denial;
	}

	function pendingEnterpriseSession(
		ports: AccountRequestPorts,
		request: Request,
		scope: string | undefined,
	) {
		return scope
			? config.enterpriseSession(request, ports.established.tenant.id, scope)
			: undefined;
	}

	function admitPendingMfa(
		ports: AccountRequestPorts,
		scope: string | undefined,
		enterprise: unknown,
	) {
		return scope ? Boolean(enterprise) : !config.enterpriseSsoRequired(ports.established.tenant.id);
	}

	return {
		/** Throttle-admitted email and password login that issues an API token. */
		async issueToken(
			ports: AccountRequestPorts,
			request: Request,
			credentials: LoginCredentials & {
				readonly tokenName: string;
				readonly expiresInDays?: number;
				readonly abilities: readonly string[];
			},
		): Promise<
			| Refused
			| PasswordLoginDenial
			| { readonly status: 'membership-required' }
			| { readonly status: 'issued'; readonly token: string; readonly expiresAt: Date }
		> {
			return passwordLogin(
				ports,
				request,
				credentials,
				async (record, child, refund) => {
					const grants = await tokens.tokenGrants(child, record);

					if (!grants && credentials.abilities.length) {
						events.record('login', 'denied', 'password');

						return { status: 'membership-required' } as const;
					}

					const issued = await tokens.createApiToken(child, record, {
						name: credentials.tokenName,
						expiresInDays: credentials.expiresInDays,
						abilities: grantTokenAbilities(credentials.abilities, grants ?? []),
					});

					await deferAuthEffect(child, refund);
					identity.recordSuccess(child, 'login', 'password');

					return { status: 'issued', ...issued } as const;
				},
				(denial, _record, child, refund) => deniedLogin(denial, child, refund),
			);
		},

		/** Throttle-admitted email and password login that starts a cookie session. */
		async signIn(
			ports: AccountRequestPorts,
			request: Request,
			credentials: LoginCredentials,
		): Promise<
			Refused | PasswordLoginDenial | { readonly status: 'signed-in'; readonly setCookie: string }
		> {
			return passwordLogin(
				ports,
				request,
				credentials,
				async (record, child, refund) => {
					const setCookie = await sessions.startSession(child, request, record);

					await deferAuthEffect(child, refund);
					identity.recordSuccess(child, 'login', 'password');

					return { status: 'signed-in', setCookie } as const;
				},
				(denial, _record, child, refund) => deniedLogin(denial, child, refund),
			);
		},

		/**
		 * Browser login: redirects to the intended page, or to the MFA challenge with the signed
		 * pending proof when the account has MFA.
		 */
		async signInBrowser(
			ports: AccountRequestPorts,
			request: Request,
			credentials: LoginCredentials,
		): Promise<
			| Refused
			| { readonly status: 'denied' }
			| { readonly status: 'challenge'; readonly response: Response }
			| { readonly status: 'signed-in'; readonly response: Response }
		> {
			return passwordLogin(
				ports,
				request,
				credentials,
				async (record, child, refund) => {
					const response = await sessions.signInBrowserSession(request, child, record);

					await deferAuthEffect(child, refund);
					identity.recordSuccess(child, 'login', 'password');

					return { status: 'signed-in', response } as const;
				},
				async (denial, record, child, refund) => {
					if (context.pendingMfa && record && denial.error === 'mfa_required') {
						const destination = sessions.requestedLoginDestination(request);

						const response = redirectTo(
							destination ? `/login/mfa?redirect=${encodeURIComponent(destination)}` : '/login/mfa',
						);

						response.headers.append(
							'set-cookie',
							context.pendingMfa.setCookie(record.id, record.auth_version),
						);
						events.record('login', 'challenge', 'password');
						await deferAuthEffect(child, refund);

						return { status: 'challenge', response } as const;
					}

					events.record('login', 'denied', 'password');

					return { status: 'denied' } as const;
				},
			);
		},

		/** Whether the request carries a pending MFA proof for the account's current epoch. */
		async hasPendingMfa(ports: AccountRequestPorts, request: Request): Promise<boolean> {
			const pending = sessions.pendingMfa().read(request);

			if (
				!admitPendingMfa(
					ports,
					pending?.scope,
					pendingEnterpriseSession(ports, request, pending?.scope),
				)
			) {
				return false;
			}

			const record = pending
				? await accounts
						.directory(ports)
						.findByIdOrThrow(pending.userId)
						.catch(() => null)
				: null;

			return Boolean(record?.is_active && record.auth_version === pending?.authVersion);
		},

		/** The second step of a browser login with MFA. */
		async completeMfaChallenge(
			ports: AccountRequestPorts,
			request: Request,
			code: string,
		): Promise<
			| Refused
			| { readonly status: 'restart'; readonly response: Response }
			| { readonly status: 'invalid-code' }
			| { readonly status: 'signed-in'; readonly response: Response }
		> {
			const proofs = sessions.pendingMfa();

			const pending = proofs.read(request);

			const enterprise = pendingEnterpriseSession(ports, request, pending?.scope);

			if (!pending || !admitPendingMfa(ports, pending.scope, enterprise)) {
				events.record('login', 'denied', 'mfa');

				return { status: 'restart', response: redirectTo('/login') };
			}

			return identity.withAccount(ports, pending.userId, async (record, child) => {
				if (!record?.is_active || record.auth_version !== pending.authVersion) {
					events.record('login', 'denied', 'mfa');

					const response = redirectTo('/login');

					response.headers.append('set-cookie', proofs.clearCookie());

					return { status: 'restart', response } as const;
				}

				const { refused, refund } = await identity.reserveCredential(request, record.email);

				if (refused) {
					identity.recordAuthRefusal(refused, 'mfa');

					return { status: 'refused', response: refused } as const;
				}

				const result = identity.checkSecondFactor(record, code.trim());

				if (!result.ok) {
					events.record('login', 'denied', 'mfa');

					return { status: 'invalid-code' } as const;
				}

				await identity.persistTotp(
					child,
					pending.userId,
					record.mfa_secret,
					result.consumedTotpStep,
				);
				await identity.persistRecovery(
					child,
					pending.userId,
					record.mfa_recovery_codes,
					result.consumedRecoveryHash,
				);
				const response = await sessions.signInBrowserSession(
					request,
					child,
					record,
					!record.password,
					enterprise && {
						scope: enterprise.connection.sessionScope,
						maxAgeSeconds: enterprise.connection.sessionMaxAgeSeconds,
					},
				);

				response.headers.append('set-cookie', proofs.clearCookie());
				await deferAuthEffect(child, refund);
				identity.recordSuccess(child, 'login', 'mfa');

				return { status: 'signed-in', response } as const;
			});
		},
	};
}
