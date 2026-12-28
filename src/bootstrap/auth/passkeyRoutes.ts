/** Passkey management, sign-in and the browser script that drives them. */

import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

import { preparePasswordVerification } from '#core/auth/passwordLogin';
import type { AppRouteMap } from '#core/contracts/di';
import { API_PREFIX } from '#core/http/apiPrefix';
import { privateJsonResponse, refusalResponse } from '#core/http/response';
import type {
	OpenApiParameter,
	OpenApiResponse,
	OpenApiSchema,
} from '#core/openapi/registeredRoute';

import type { createHttpKernel } from '../httpKernel';
import type { BusinessRequestPorts } from '../persistenceContracts';

import { MISSING_ACCOUNT_LOCK_ID } from './accountAccess';
import type { AccountRecord } from './accountDirectory';
import type { AccountRequestPorts } from './accountFlows';
import {
	confirmationRequired,
	emailUnverified,
	loginDenied,
	unsupportedCredential,
	wrongPassword,
} from './accountRefusals';
import type { AccountRouteFeatures } from './accountRoutes';
import type { AccountServices } from './accounts';
import { passkeyBrowserScript } from './passkeyBrowserScript';
import { passkeyOrigin } from './passkeyOrigin';
import { passkeyAccount, passkeySignInOptions } from './passkeys';

type Kernel = ReturnType<typeof createHttpKernel>;

/** Where the pages load the browser half of the passkey flows from. */
export const PASSKEY_SCRIPT_PATH = '/_strata/passkeys.js';

interface Input {
	action?: string;
	id?: string;
	name?: string;
	email?: string;
	password?: string;
	mfa_code?: string;
	mode?: string;
	registration?: RegistrationResponseJSON;
	assertion?: AuthenticationResponseJSON;
}

const DEVICE_ID = /^[a-zA-Z0-9_-]{1,1364}$/;

/** An optional peer: applications without passkeys never load it. */
function protocol() {
	return import('@simplewebauthn/server');
}

function deny() {
	return refusalResponse(422, 'Passkey request denied.');
}

export function passkeyRoutes(
	kernel: Kernel,
	services: AccountServices,
	{ cookie, token, rls }: AccountRouteFeatures,
): AppRouteMap {
	const { appUrl } = services.config;

	const tokenIdentity = cookie ? {} : { token: 'identity' as const };

	const originParameter: OpenApiParameter = {
		in: 'header',
		name: 'Origin',
		required: true,
		description: 'The application origin.',
		schema: { type: 'string', format: 'uri' },
	};

	const denied: OpenApiResponse = { description: 'Passkey request denied' };

	const refused: OpenApiResponse = {
		description:
			'The email address is not verified (`email_unverified`), or the credential cannot manage passkeys (`credential_not_supported`)',
	};

	const protocolObject = { type: 'object', additionalProperties: true } as const;

	const json = (schema: OpenApiSchema) => ({ 'application/json': { schema } });

	/** The body is caller input: every field read here is checked before it is typed. */
	function isInput(body: unknown): body is Input {
		if (!body || typeof body !== 'object') {
			return false;
		}

		if ('mfa_code' in body && body.mfa_code !== undefined && typeof body.mfa_code !== 'string') {
			return false;
		}

		if (
			'id' in body &&
			body.id !== undefined &&
			(typeof body.id !== 'string' || !DEVICE_ID.test(body.id))
		) {
			return false;
		}

		return !(
			'assertion' in body &&
			body.assertion !== undefined &&
			(!body.assertion || typeof body.assertion !== 'object')
		);
	}

	async function input(request: Request): Promise<Input | null> {
		const origin = passkeyOrigin(appUrl, request, rls);

		if (
			origin === null ||
			request.headers.get('origin') !== origin ||
			request.headers.get('content-type')?.split(';')[0] !== 'application/json'
		) {
			return null;
		}

		const body: unknown = await request.json().catch(() => null);

		return isInput(body) ? body : null;
	}

	const workspaceOf = (ports: BusinessRequestPorts) =>
		rls ? String(ports.established.tenant.id) : 'default';

	async function account(request: Request, ports: BusinessRequestPorts, record: AccountRecord) {
		if (!record.email || !record.is_active || !record.email_verified_at) {
			return null;
		}

		return passkeyAccount(
			await protocol(),
			services.config,
			ports.database,
			{ ...record, email: record.email },
			workspaceOf(ports),
			// Every caller has read its body through `input`, or asks for no ceremony.
			passkeyOrigin(appUrl, request, rls) ?? '',
		);
	}

	/** The passkeys of the locked, signed-in account, or the answer when it can hold none. */
	async function passkeysOf(request: Request, ports: BusinessRequestPorts, record: AccountRecord) {
		if (!record.email_verified_at) {
			return emailUnverified();
		}

		return (await account(request, ports, record)) ?? deny();
	}

	/** The signed-in account that may manage passkeys: a browser session, or a token without one. */
	async function manager(request: Request, ports: BusinessRequestPorts) {
		const { user, credentialSource } = await ports.auth.resolveWithSource(request);

		if (!user) {
			return null;
		}

		if (
			cookie
				? credentialSource !== 'session'
				: credentialSource !== 'bearer' || user.tokenId === undefined
		) {
			return null;
		}

		return user;
	}

	const list = kernel.route(
		async function listPasskeys(request, ports) {
			const user = await manager(request, ports);

			if (!user) {
				return unsupportedCredential();
			}

			return services.workflows.withPrincipal(ports, user, async (record, child) => {
				const keys = await passkeysOf(request, child, record);

				return keys instanceof Response
					? keys
					: privateJsonResponse({ devices: await keys.devices() });
			});
		},
		{
			auth: 'required',
			identity: true,
			...tokenIdentity,
			openApi: {
				summary: 'List enrolled passkeys',
				credentialSources: [cookie ? 'session' : 'bearer'],
				responses: {
					200: {
						description: 'Passkey devices',
						content: json({
							type: 'object',
							properties: { devices: { type: 'array', items: protocolObject } },
							required: ['devices'],
						}),
					},
					403: refused,
					409: { description: 'Account changed' },
					422: denied,
				},
			},
		},
	);

	async function applyMutation(
		request: Request,
		child: BusinessRequestPorts,
		record: AccountRecord,
		body: Input,
	) {
		const keys = await passkeysOf(request, child, record);

		if (keys instanceof Response) {
			return keys;
		}

		const name = typeof body.name === 'string' ? body.name.trim() : '';

		if (body.action !== 'remove' && (!name || name.length > 80 || /[\p{Cc}]/u.test(name))) {
			return deny();
		}

		if (body.action === 'register' && body.registration) {
			if (!(await keys.register(body.registration, name))) {
				return deny();
			}
		} else if (body.action === 'rename' && typeof body.id === 'string') {
			if (!(await keys.rename(body.id, name))) {
				return deny();
			}
		} else if (body.action === 'remove' && typeof body.id === 'string') {
			if (!(await keys.remove(body.id))) {
				return deny();
			}
		} else {
			return deny();
		}

		return privateJsonResponse({ devices: await keys.devices() });
	}

	const manage = kernel.route(
		async function managePasskeys(request, ports) {
			const user = await manager(request, ports);

			if (!user) {
				return unsupportedCredential();
			}

			const body = await input(request);

			if (!body) {
				return deny();
			}

			if (body.action === 'options') {
				return services.workflows.withPrincipal(ports, user, async (record, child) => {
					// Asked before the device makes a passkey, not only when it is saved.
					if (
						cookie &&
						!record.password &&
						!services.workflows.hasFreshConfirmation(request, user)
					) {
						return confirmationRequired();
					}

					const keys = await passkeysOf(request, child, record);

					return keys instanceof Response
						? keys
						: privateJsonResponse(await keys.begin('register'));
				});
			}

			const { password } = body;

			const candidate = await services.accounts.directory(ports).findByIdOrThrow(user.id);

			if (!candidate.email) {
				return deny();
			}

			const outcome = await services.workflows.withAttempt(
				request,
				candidate.email,
				async (refund) => {
					// A passwordless browser session proves itself with a fresh confirmation instead.
					if (cookie && !candidate.password) {
						if (!services.workflows.hasFreshConfirmation(request, user)) {
							return confirmationRequired();
						}

						return services.workflows.withPrincipal(ports, user, async (record, child) => {
							if (record.password) {
								return deny();
							}

							await refund(child);

							return applyMutation(request, child, record, body);
						});
					}

					if (typeof password !== 'string' || !password) {
						return deny();
					}

					// Hashed before the account is locked.
					const verification = await preparePasswordVerification(password, candidate.password);

					return services.workflows.withPrincipal(ports, user, async (record, child) => {
						const result = await services.workflows.authenticatePassword(
							child,
							record,
							body.mfa_code,
							verification,
						);

						if (!result.ok) {
							return result.error === 'invalid_credentials'
								? wrongPassword('password')
								: loginDenied(result.error);
						}

						await refund(child);

						return applyMutation(request, child, record, body);
					});
				},
			);

			return outcome instanceof Response ? outcome : outcome.response;
		},
		{
			auth: 'required',
			identity: true,
			...tokenIdentity,
			openApi: {
				summary: 'Manage enrolled passkeys',
				credentialSources: [cookie ? 'session' : 'bearer'],
				description: cookie
					? 'Mutations require a password, or a fresh confirmation for a passwordless session.'
					: 'Mutations require the current password.',
				parameters: [originParameter],
				requestBody: {
					required: true,
					content: json({
						oneOf: [
							{
								type: 'object',
								properties: { action: { const: 'options' } },
								required: ['action'],
							},
							...[
								{
									action: 'register',
									fields: {
										registration: protocolObject,
										name: { type: 'string', maxLength: 80 },
									},
									required: ['registration', 'name'],
								},
								{
									action: 'rename',
									fields: {
										id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,1364}$' },
										name: { type: 'string', maxLength: 80 },
									},
									required: ['id', 'name'],
								},
								{
									action: 'remove',
									fields: { id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,1364}$' } },
									required: ['id'],
								},
							].map((command) => ({
								type: 'object',
								properties: {
									action: { const: command.action },
									password: { type: 'string' },
									mfa_code: { type: 'string' },
									...command.fields,
								},
								required: ['action', ...command.required, ...(cookie ? [] : ['password'])],
							})),
						],
					}),
				},
				responses: {
					200: {
						description: 'WebAuthn creation options or updated passkey devices',
						content: json(protocolObject),
					},
					401: { description: 'A code from the authenticator is required (`mfa_required`)' },
					403: refused,
					409: { description: 'Account changed' },
					422: { description: 'Passkey request denied, or a wrong password or code' },
					...(cookie ? { 423: { description: 'Password confirmation required' } } : {}),
					429: { description: 'Too many confirmation attempts' },
				},
			},
		},
	);

	const signIn = kernel.route(
		async function signInWithPasskey(request, ports) {
			if (services.config.enterpriseSsoRequired(ports.established.tenant.id)) {
				services.events.record('login', 'denied', 'passkey');

				return deny();
			}

			const body = await input(request);

			if (!body || typeof body.email !== 'string') {
				return deny();
			}

			const email = body.email.trim().toLowerCase();

			if (!email?.includes('@') || email.length > 254 || /[\p{Cc}]/u.test(email)) {
				return deny();
			}

			const { mode, assertion } = body;

			if (!((cookie && mode === 'session') || (token && mode === 'token'))) {
				return deny();
			}

			const purpose = mode === 'session' ? 'session' : 'token';

			// Signed in, or refused with an event of its own.
			let recorded = false;

			const attempt = async (refund: (selected: AccountRequestPorts) => Promise<void>) => {
				const candidate = await services.accounts.directory(ports).findByEmail(email);

				// An unknown address takes the same locked read and gets options like a known one.
				return services.workflows.withAccount(
					ports,
					candidate?.id ?? MISSING_ACCOUNT_LOCK_ID,
					async (record, child) => {
						const keys =
							candidate && record?.email === email && (await account(request, child, record));

						if (!record || !keys) {
							return assertion
								? deny()
								: privateJsonResponse(
										await passkeySignInOptions(
											await protocol(),
											services.config,
											child.database,
											null,
											purpose,
											workspaceOf(child),
										),
									);
						}

						if (!assertion) {
							return privateJsonResponse(await keys.begin(purpose));
						}

						if (!(await keys.authenticate(purpose, assertion))) {
							return deny();
						}

						const complete = async (
							refundCode?: (selected: AccountRequestPorts) => Promise<void>,
						) => {
							const mfa = services.workflows.checkSecondFactor(record, body.mfa_code);

							if (!mfa.ok) {
								return deny();
							}

							await services.workflows.persistSecondFactor(child, record, mfa);
							recorded = true;
							await refund(child);
							await refundCode?.(child);

							if (purpose === 'session') {
								const setCookie = await services.workflows.startSession(child, request, record);

								const response = privateJsonResponse({ ok: true });

								response.headers.append('set-cookie', setCookie);
								services.workflows.recordSuccess(child, 'login', 'passkey');

								return services.workflows.rotateBrowserCsrf(response);
							}

							const issued = await services.workflows.createApiToken(child, record, {
								name: 'Passkey',
								abilities: [],
							});

							services.workflows.recordSuccess(child, 'login', 'passkey');

							return privateJsonResponse({
								token: issued.token,
								expires_at: issued.expiresAt.toISOString(),
							});
						};

						// A code can be guessed, so it counts against the account across addresses. Only
						// the holder of the passkey gets this far.
						if (!(record.mfa_enabled && body.mfa_code)) {
							return complete();
						}

						const coded = await services.workflows.withAttempt(request, email, complete, {
							purpose: 'passkey-code',
							signIn: 'passkey',
						});

						if (coded instanceof Response) {
							return coded;
						}

						recorded = true;

						return coded.response;
					},
				);
			};

			const outcome = await services.workflows.withAttempt(request, email, attempt, {
				purpose: 'passkey',
				signIn: 'passkey',
			});

			if (!(outcome instanceof Response)) {
				return outcome.response;
			}

			if (assertion && !recorded) {
				services.events.record('login', 'denied', 'passkey');
			}

			return outcome;
		},
		{
			identity: true,
			openApi: {
				summary: 'Start or complete passkey sign-in',
				description: 'Omit the WebAuthn assertion to request authentication options.',
				parameters: [originParameter],
				requestBody: {
					required: true,
					content: json({
						type: 'object',
						properties: {
							email: { type: 'string', maxLength: 254 },
							mode: { enum: [...(cookie ? ['session'] : []), ...(token ? ['token'] : [])] },
							assertion: protocolObject,
							mfa_code: { type: 'string' },
						},
						required: ['email', 'mode'],
					}),
				},
				responses: {
					200: {
						description: 'WebAuthn authentication options or the issued credential',
						content: json(protocolObject),
					},
					422: denied,
					429: { description: 'Too many authentication attempts' },
				},
			},
		},
	);

	return {
		[`${API_PREFIX}/auth/passkeys`]: { GET: list, POST: manage },
		[`${API_PREFIX}/auth/passkeys/login`]: { POST: signIn },
	};
}

export function passkeyScriptRoutes(kernel: Kernel, appUrl: string, rls: boolean): AppRouteMap {
	return {
		[PASSKEY_SCRIPT_PATH]: kernel.document(
			(request: Request) =>
				// Empty where passkeys do not work, so the page's panel stays bare.
				new Response(passkeyOrigin(appUrl, request, rls) ? passkeyBrowserScript() : '', {
					headers: {
						'content-type': 'text/javascript; charset=utf-8',
						// Not even for the Back button: the words follow the visitor's language.
						'cache-control': 'private, no-store',
					},
				}),
		),
	};
}
