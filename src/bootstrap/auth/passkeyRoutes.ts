/** Passkey management, sign-in and the browser script that drives them. */

import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

import type { AppRouteDeclarations } from '#core/contracts/di';
import { API_PREFIX } from '#core/http/apiPrefix';
import { privateJsonResponse, refusalResponse } from '#core/http/response';
import type {
	OpenApiParameter,
	OpenApiResponse,
	OpenApiSchema,
} from '#core/openapi/registeredRoute';

import type { createHttpKernel } from '../httpKernel';
import type { BusinessRequestPorts } from '../persistenceContracts';

import { deferAuthEffect } from './accountAccess';
import type { AccountRecord } from './accountDirectory';
import type { AccountRouteFeatures } from './accountRoutes';
import { MISSING_ACCOUNT_LOCK_ID } from './accountWorkflows';
import type { AccountConfig, AccountServices } from './accounts';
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
	services: AccountServices<AccountConfig>,
	{ cookie, token, rls }: AccountRouteFeatures,
): AppRouteDeclarations {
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
				return deny();
			}

			const { id, authVersion } = user;

			return services.workflows.withAccount(ports, id, async (record, child) => {
				if (!record || record.auth_version !== authVersion) {
					return deny();
				}

				if (record.is_active && !record.email_verified_at) {
					return refusalResponse(403, 'Your email address is not verified.', 'email_unverified');
				}

				const keys = await account(request, child, record);

				if (!keys) {
					return deny();
				}

				return privateJsonResponse({ devices: await keys.devices() });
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
					403: { description: 'The email address is not verified (`email_unverified`)' },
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
		const keys = await account(request, child, record);

		if (!keys) {
			return deny();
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
				return deny();
			}

			const { id, authVersion } = user;

			const body = await input(request);

			if (!body) {
				return deny();
			}

			if (body.action === 'options') {
				return services.workflows.withAccount(ports, id, async (record, child) => {
					const keys =
						record &&
						record.auth_version === authVersion &&
						(await account(request, child, record));

					return keys ? privateJsonResponse(await keys.begin('register')) : deny();
				});
			}

			const { password } = body;

			const candidate = await services.accounts.directory(ports).findByIdOrThrow(id);

			if (!candidate.email) {
				return deny();
			}

			let refund: () => Promise<void> = async () => {};

			const refused = await services.credentialAdmission(request, candidate.email, (release) => {
				refund = release;
			});

			if (refused) {
				return refused;
			}

			// A passwordless browser session proves itself with a fresh confirmation instead.
			if (cookie && !candidate.password && services.workflows.hasFreshConfirmation(request, user)) {
				return services.workflows.withAccount(ports, id, async (record, child) => {
					if (!record || record.password || record.auth_version !== authVersion) {
						return deny();
					}

					await deferAuthEffect(child, refund);

					return applyMutation(request, child, record, body);
				});
			}

			if (typeof password !== 'string' || !password) {
				return deny();
			}

			return services.workflows.withPasswordAccount(
				ports,
				candidate.email,
				password,
				async (record, child, verification) => {
					if (!record || record.id !== id || record.auth_version !== authVersion) {
						return deny();
					}

					const result = await services.workflows.authenticatePassword(
						child,
						record,
						password,
						body.mfa_code,
						verification,
					);

					if (!result.ok) {
						return deny();
					}

					await deferAuthEffect(child, refund);

					return applyMutation(request, child, record, body);
				},
			);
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
					422: denied,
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

			let refund: () => Promise<void> = async () => {};

			const refused = await services.credentialAdmission(
				request,
				email,
				(release) => {
					refund = release;
				},
				'passkey',
			);

			if (refused) {
				services.workflows.recordAuthRefusal(refused, 'passkey');

				return refused;
			}

			const candidate = await services.accounts.directory(ports).findByEmail(email);

			// Signed in, or refused with an event of its own.
			let recorded = false;

			// An unknown address takes the same locked read and gets options like a known one.
			const response = await services.workflows.withAccount(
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

					let refundCode: () => Promise<void> = async () => {};

					// A code can be guessed, so it counts against the account across addresses. Only
					// the holder of the passkey gets this far.
					if (record.mfa_enabled && body.mfa_code) {
						const limited = await services.credentialAdmission(
							request,
							email,
							(release) => {
								refundCode = release;
							},
							'passkey-code',
						);

						if (limited) {
							services.workflows.recordAuthRefusal(limited, 'passkey');
							recorded = true;

							return limited;
						}
					}

					const mfa = services.workflows.checkSecondFactor(record, body.mfa_code);

					if (!mfa.ok) {
						return deny();
					}

					await services.workflows.persistSecondFactor(child, record, mfa);
					recorded = true;
					await deferAuthEffect(child, refund);
					await deferAuthEffect(child, refundCode);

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
				},
			);

			if (assertion && !recorded) {
				services.events.record('login', 'denied', 'passkey');
			}

			return response;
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

export function passkeyScriptRoutes(
	kernel: Kernel,
	appUrl: string,
	rls: boolean,
): AppRouteDeclarations {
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
