import { isTokenCredential } from '@getstrata/core/auth/authContext';
import { establishedAuthReader, runWithEstablishedAuth } from '@getstrata/core/auth/authReader';
import { CredentialAdmissionError } from '@getstrata/core/auth/basicAuthGuard';
import { absentAuth, type AuthOutcome, validatedAuthOutcome } from '@getstrata/core/auth/guard';
import { runWithMembershipSnapshot } from '@getstrata/core/auth/membershipContext';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { DB } from '@getstrata/core/database/model';
import {
	BadRequestError,
	ForbiddenError,
	InternalServerError,
	InvalidCredentialsError,
} from '@getstrata/core/errors/http';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { errorResponse } from '@getstrata/core/http/response';
import { webErrorResponse } from '@getstrata/core/http/webErrorResponse';
import {
	type ApplicationConfig,
	prepareExecutionMetadata,
} from '@getstrata/core/runtime/application';
import {
	createPublicTenantSelector,
	publicTenantHostname,
} from '@getstrata/core/tenant/publicTenantHost';
import {
	runWithTenant,
	snapshotTenantContext,
	type TenantContext,
} from '@getstrata/core/tenant/tenantContext';
import { DEFAULT_TENANT, resolveTenantForRequest } from '@getstrata/core/tenant/tenantMiddleware';

import { businessPorts } from '#strata-http-route';

import { bindScimCredentialRevocation } from './auth/scimLifecycle';
import type { GuestRedirect } from './httpRoutePolicy';
import type {
	BusinessRequestPorts,
	BusinessRouteHandler,
	EstablishedRequest,
	HttpPersistenceOptions,
	IdentityPolicyMode,
	MetadataPorts,
	VerifiedTenantResolver,
} from './persistenceContracts';
import { checkRequestActive } from './requestCancellation';
import { sharedIdentityLookups, type SharedLookups } from './sharedIdentityLookups';

export { HTTP_PERSISTENCE_OPTIONS } from '#strata-http-route';

function snapshotAuth(input: AuthOutcome): EstablishedRequest['auth'] {
	const auth = validatedAuthOutcome(input);

	if (auth.status === 'error') {
		throw Object.assign(new InternalServerError(), { cause: auth.error });
	}

	if (auth.status === 'invalid') {
		throw new InvalidCredentialsError();
	}

	const user = auth.user;

	const name = user?.name;

	const email = user?.email;

	return Object.freeze({
		credentialSource: auth.credentialSource,
		user: user
			? Object.freeze({
					id: user.id,
					...(typeof name === 'string' ? { name } : {}),
					...(typeof email === 'string' ? { email } : {}),
					...(user.role !== undefined ? { role: user.role } : {}),
					isActive: user.isActive,
					authVersion: user.authVersion,
					...(user.mfaEnabled === true ? { mfaEnabled: true } : {}),
					...(user.tokenId !== undefined ? { tokenId: user.tokenId } : {}),
					...(user.abilities ? { abilities: Object.freeze([...user.abilities]) } : {}),
					...(user.emailVerifiedAt !== undefined
						? {
								emailVerifiedAt:
									user.emailVerifiedAt instanceof Date
										? user.emailVerifiedAt.toISOString()
										: user.emailVerifiedAt,
							}
						: {}),
				})
			: null,
	});
}

function workspaceAccess(
	auth: EstablishedRequest['auth'],
	tenant: TenantContext,
	memberships: EstablishedRequest['memberships'],
	grants: NonNullable<MetadataPorts['workspaceAbilities']>,
	accountOnly: boolean,
): EstablishedRequest {
	const user = auth.user;

	const current = memberships.find((row) => row.organization_id === tenant.id);

	if (!user || !current || !['owner', 'admin', 'member'].includes(current.role)) {
		if (!accountOnly || !user) {
			// A token reaches only the workspace it was issued in, whatever its holder belongs to.
			throw new ForbiddenError(
				user?.tokenId !== undefined
					? 'This API token does not give access to this workspace. Create one while signed in to this workspace, with the abilities it needs.'
					: 'Your account is not a member of this workspace yet. Ask a workspace administrator to invite you.',
			);
		}

		const principal = Object.freeze({ ...user, role: 'member', abilities: Object.freeze([]) });

		return Object.freeze({
			auth: Object.freeze({ ...auth, user: principal }),
			tenant,
			memberships: Object.freeze([]),
		});
	}

	const role = user.mfaEnabled && user.emailVerifiedAt ? current.role : 'member';

	const allowed = grants(role);

	const claims = user.abilities ?? [];

	const abilities = isTokenCredential(user, auth.credentialSource)
		? allowed.filter((ability) => claims.includes(ability))
		: [...allowed];

	// A platform role must never become an organization grant. Tenant policies
	// use the selected membership snapshot, including for platform staff.
	const principal = Object.freeze({ ...user, role: 'member', abilities: Object.freeze(abilities) });

	return Object.freeze({
		auth: Object.freeze({ ...auth, user: principal }),
		tenant,
		memberships: Object.freeze([Object.freeze({ ...current, role })]),
		workspaceMembershipRole: current.role,
	});
}

function snapshotTenant(tenant: TenantContext): TenantContext {
	const snapshot = snapshotTenantContext(tenant);

	if (!snapshot) {
		throw new TypeError('HTTP metadata must establish a valid tenant identity.');
	}

	return snapshot;
}

/**
 * Authenticate and read the memberships in the one transaction the lookups share. Nothing else
 * of the application runs while it is open, so a request holds one connection at a time.
 */
async function identifyTogether(together: SharedLookups, lookup: MetadataPorts, request: Request) {
	let verified: AuthOutcome | undefined;

	try {
		return await together(request, async () => {
			const outcome = validatedAuthOutcome(await lookup.authenticate(request));

			verified = outcome;

			// Nothing is read for a credential that was not verified.
			const auth =
				outcome.status === 'authenticated' && outcome.user ? snapshotAuth(outcome) : undefined;

			const memberships = auth?.user ? await lookup.memberships(auth.user) : undefined;

			return { outcome, auth, memberships };
		});
	} catch (error) {
		// A guard that met a failed statement has reported it; the transaction that statement
		// aborted adds nothing to the outcome.
		if (verified?.status !== 'error') {
			throw error;
		}

		return { outcome: verified, auth: undefined, memberships: undefined };
	}
}

export function createHttpPersistence(
	invoke: PersistenceInvocation,
	options: HttpPersistenceOptions,
) {
	if (!['none', 'rls'].includes(options.tenancy)) {
		throw new TypeError('HTTP tenancy must be none or rls.');
	}

	const invalidSessionCookie = options.invalidSessionCookie
		? Object.freeze({ ...options.invalidSessionCookie })
		: undefined;

	// A custom factory may authenticate by other means, even without HTTP headers.
	const anonymous: EstablishedRequest | undefined =
		options.tenancy === 'none' &&
		Object.hasOwn(options.metadata, 'standardCredentials') &&
		options.metadata.standardCredentials === true
			? Object.freeze({
					auth: Object.freeze({ user: null, credentialSource: null }),
					tenant: snapshotTenant(DEFAULT_TENANT),
					memberships: Object.freeze([]),
				})
			: undefined;

	// The route declaration belongs to this kernel. Keep one validated descriptor
	// per live declaration, even when the same handler serves multiple templates.
	// One detached, frozen snapshot per route and credential kind (and one for identity
	// lookup): envelope normalization reuses it instead of copying the fields per request.
	const routeMetadata = new WeakMap<object, Map<string | null, ApplicationConfig>>();

	const snapshotFor = (
		route: object,
		routeTemplate: string,
		credentialSource: string | null,
		phase: 'metadata' | 'business' = 'business',
	) => {
		let snapshots = routeMetadata.get(route);

		if (!snapshots) {
			snapshots = new Map();
			routeMetadata.set(route, snapshots);
		}

		const key = phase === 'metadata' ? phase : credentialSource;

		const previous = snapshots.get(key);

		if (previous && previous.routeTemplate === routeTemplate) {
			return previous;
		}

		const prepared = prepareExecutionMetadata(
			phase === 'metadata' ? { routeTemplate, phase } : { routeTemplate, phase, credentialSource },
		);

		snapshots.set(key, prepared);

		return prepared;
	};

	const selectPublic = options.publicTenancy
		? createPublicTenantSelector(options.publicTenancy)
		: undefined;

	return async <T extends Request>(
		request: T,
		handler: BusinessRouteHandler<T>,
		identity?: readonly IdentityPolicyMode[],
		scim = false,
		admit?: (request: T) => Promise<Response | undefined>,
		verifiedTenant?: VerifiedTenantResolver<T>,
		route: {
			readonly workspaceAccount?: boolean;
			readonly admitApiTokens?: boolean;
			readonly guestRedirect?: GuestRedirect;
		} = {},
		read?: (request: T) => Response | Promise<Response>,
	): Promise<Response> => {
		const meta = currentRequestMeta();

		const { requestId: externalId, presentation, transport } = meta;

		if (transport) {
			transport.phase = 'metadata';
		}

		const routeTemplate = meta.routeTemplate ?? '';

		const readIdentity = () =>
			invoke(
				{
					kind: 'request',
					externalId,
					signal: request.signal,
					metadata: snapshotFor(route, routeTemplate, null, 'metadata'),
					actor: { kind: 'system', policy: 'http.identity-metadata' },
				},
				async (ports) => {
					if (verifiedTenant) {
						const tenantId = await verifiedTenant(request, ports);

						if (tenantId instanceof Response) {
							return tenantId;
						}

						if (!Number.isSafeInteger(tenantId) || tenantId < 1) {
							throw new Error('Verified tenant route must resolve a positive workspace id.');
						}

						const tenant =
							options.tenancy === 'rls'
								? await options.metadata(ports).tenant(tenantId)
								: DEFAULT_TENANT;

						if (!tenant || tenant.id !== tenantId) {
							throw new ForbiddenError('Verified workspace is unavailable.');
						}

						return Object.freeze({
							auth: Object.freeze({ user: null, credentialSource: null }),
							memberships: Object.freeze([]),
							tenant: snapshotTenant(tenant),
						});
					}

					if (scim) {
						if (!options.scim) {
							throw new Error('Explicit SCIM metadata authentication is required.');
						}

						const tenant = await options.scim(request, ports.database);

						if (tenant instanceof Response) {
							return tenant;
						}

						return Object.freeze({
							auth: Object.freeze({ user: null, credentialSource: 'bearer' as const }),
							memberships: Object.freeze([]),
							tenant: snapshotTenant(tenant),
						});
					}

					const lookup = options.metadata(ports);

					const shared = sharedIdentityLookups(lookup);

					const together = shared ? await identifyTogether(shared, lookup, request) : undefined;

					let outcome =
						together?.outcome ?? validatedAuthOutcome(await lookup.authenticate(request));

					if (
						outcome.status === 'error' &&
						outcome.credentialSource === 'basic' &&
						outcome.error instanceof CredentialAdmissionError
					) {
						return outcome.error.response;
					}

					if (
						outcome.status === 'invalid' &&
						outcome.credentialSource === 'session' &&
						invalidSessionCookie &&
						request.headers
							.get('cookie')
							?.split(';')
							.some((part) => part.trim().startsWith(`${invalidSessionCookie.name}=`))
					) {
						if (presentation && meta.errorFormat !== 'json') {
							presentation.expiredSession = invalidSessionCookie;
							outcome = absentAuth;
						} else {
							const error = new InvalidCredentialsError();

							const response = (await webErrorResponse(error, request)) ?? errorResponse(error);

							response.headers.append('Set-Cookie', invalidSessionCookie.expiredHeader);

							return response;
						}
					}

					let auth = together?.auth ?? snapshotAuth(outcome);

					if (
						route.admitApiTokens === false &&
						auth.user &&
						isTokenCredential(auth.user, auth.credentialSource)
					) {
						throw new ForbiddenError('This route does not accept API tokens.');
					}

					const workspace = options.tenancy === 'rls' && lookup.workspaceAbilities;

					const resolveTenant = async (id: number) => {
						const result = await lookup.tenant(id);

						if (result === null) {
							return null;
						}

						const snapshot = snapshotTenant(result);

						if (snapshot.id !== id) {
							throw new Error('Tenant resolver returned a different tenant identity.');
						}

						return snapshot;
					};

					const tenant =
						options.tenancy === 'none'
							? snapshotTenant(DEFAULT_TENANT)
							: await resolveTenantForRequest(
									request,
									{
										// Resolve the approved host before consulting workspace permissions.
										auth: workspace ? { user: null, credentialSource: null } : auth,
										config: {
											enabled: true,
											production: options.production,
											allowDevHeaders: options.allowTenantDevHeaders,
										},
										resolveTenant,
										userTenantId: lookup.userTenantId,
									},
									resolveTenant,
									selectPublic,
								);

					if (
						auth.user &&
						lookup.admitWorkspaceCredential?.(request, tenant.id, auth.credentialSource) === false
					) {
						auth = snapshotAuth(absentAuth);
					}

					// A guest route serves anonymous visitors alone: nothing of it runs for anyone else.
					if (route.guestRedirect && auth.user) {
						return Response.redirect(await route.guestRedirect(auth.user), 302);
					}

					// Name the signed-in visitor before anything below can refuse the request, so its
					// error page keeps the signed-in header. No platform grant is shown.
					if (presentation && auth.user) {
						presentation.user = Object.freeze({ ...auth.user, role: 'member', abilities: [] });
					}

					const memberships = auth.user
						? (together?.memberships ?? (await lookup.memberships(auth.user)))
						: [];

					const workspaceHostname =
						workspace && selectPublic ? publicTenantHostname(request) : undefined;

					if (workspace && auth.user) {
						const header = request.headers.get('x-tenant-id')?.trim();

						if (header && (!/^[1-9]\d*$/.test(header) || !Number.isSafeInteger(Number(header)))) {
							throw new BadRequestError(
								'Invalid x-tenant-id header. Expected a positive integer tenant ID.',
							);
						}

						if (header && Number(header) !== tenant.id) {
							throw new ForbiddenError('Tenant header does not match the selected workspace.');
						}

						if (
							presentation &&
							!route.workspaceAccount &&
							!memberships.some((row) => row.organization_id === tenant.id)
						) {
							presentation.membershipRequired = true;
						}

						const selected = workspaceAccess(
							auth,
							tenant,
							memberships,
							workspace,
							route.workspaceAccount === true,
						);

						// An identity-only token can report its holder's membership without carrying
						// any membership grants. A scoped token likewise keeps its issuing host boundary.
						const accountMemberships =
							route.workspaceAccount &&
							auth.user.tokenId !== undefined &&
							!selected.workspaceMembershipRole
								? await lookup.memberships({ ...auth.user, tokenId: undefined })
								: [];

						const workspaceMembershipRole =
							selected.workspaceMembershipRole ??
							accountMemberships.find((row) => row.organization_id === tenant.id)?.role;

						return Object.freeze({ ...selected, workspaceHostname, workspaceMembershipRole });
					}

					return Object.freeze({
						auth,
						tenant,
						memberships: Object.freeze(memberships.map((row) => Object.freeze({ ...row }))),
						workspaceHostname,
					});
				},
			);

		const established: EstablishedRequest | Response =
			anonymous &&
			!verifiedTenant &&
			!scim &&
			!request.headers.has('authorization') &&
			!request.headers.has('cookie') &&
			!request.headers.has('x-authenticated-user-id')
				? anonymous
				: await readIdentity();

		if (established instanceof Response) {
			return established;
		}

		if (presentation) {
			presentation.user = established.auth.user;

			if (options.tenancy === 'rls' && established.auth.user) {
				presentation.workspace = {
					id: established.tenant.id,
					slug: established.tenant.slug,
					role: established.workspaceMembershipRole ?? null,
					effectiveRole: established.memberships[0]?.role ?? null,
				};
			}
		}

		const correlation = meta.logCorrelation;

		if (correlation) {
			correlation.tenantId = established.tenant.id;
		}

		// Use the same anonymous context for admission and the read. Credential
		// lookups, tenant selection and transport hooks still require an owned scope.
		if (read && established === anonymous) {
			return runWithEstablishedAuth(request, established.auth, () =>
				runWithTenant(established.tenant, async () => {
					const refusal = await admit?.(request);

					if (refusal) {
						return refusal;
					}

					checkRequestActive(request);

					if (transport) {
						transport.phase = 'business';
					}

					return runWithMembershipSnapshot(established.memberships, () => read(request));
				}),
			);
		}

		// Count the request once its identity and tenant are known, before the business
		// invocation opens a transaction: a refused request costs no tenant work.
		const refused = admit
			? await runWithEstablishedAuth(request, established.auth, () =>
					runWithTenant(established.tenant, () => admit(request)),
				)
			: undefined;

		if (refused) {
			return refused;
		}

		let claims: Record<string, string | number | boolean | readonly string[] | null> | undefined;

		if (established.auth.user) {
			claims = {};
			for (const [key, value] of Object.entries(established.auth.user)) {
				if (value !== undefined) {
					if (
						value === null ||
						typeof value === 'string' ||
						typeof value === 'number' ||
						typeof value === 'boolean' ||
						Array.isArray(value)
					) {
						claims[key] = value;
					}
				}
			}
		}

		if (transport) {
			transport.phase = identity ? 'identity-operation' : 'business';
		}

		return invoke(
			{
				kind: 'request',
				externalId,
				signal: request.signal,
				metadata:
					!verifiedTenant && !identity
						? snapshotFor(route, routeTemplate, established.auth.credentialSource)
						: {
								routeTemplate,
								phase: verifiedTenant ? 'verified-integration' : 'identity-operation',
								credentialSource: established.auth.credentialSource,
							},
				...(verifiedTenant
					? { actor: { kind: 'system' as const, policy: 'http.verified-integration' } }
					: scim
						? { actor: { kind: 'system' as const, policy: 'http.scim' } }
						: identity
							? { actor: { kind: 'system' as const, policy: 'http.identity-operation' } }
							: claims
								? { actor: { kind: 'principal' as const, claims } }
								: {}),
				...(options.tenancy === 'rls' || scim ? { tenant: { id: established.tenant.id } } : {}),
			},
			(ports, execution) => {
				const policy: import('@getstrata/core/contracts/persistence').ScopedPolicy = Object.freeze<
					import('@getstrata/core/contracts/persistence').ScopedPolicy
				>({
					// Async so that a refused policy rejects instead of throwing.
					run: async (selected, mode, work) => {
						const allowed =
							mode.kind === 'tenant'
								? identity === undefined
								: identity?.includes(mode.kind) === true;

						if (!allowed) {
							throw new Error(
								identity
									? 'Identity routes allow only the declared identifier database policy.'
									: 'Business routes allow only their established tenant database policy.',
							);
						}

						return ports.policy.run(selected, mode, work);
					},
				});

				if (scim && options.tenancy === 'rls') {
					bindScimCredentialRevocation(policy, ports.policy, established.tenant.id);
				}

				const work = (database: BusinessRequestPorts['database']) =>
					runWithEstablishedAuth(request, established.auth, () =>
						runWithMembershipSnapshot(established.memberships, () => {
							const execute = () =>
								handler(
									request,
									businessPorts({
										database,
										auth: establishedAuthReader,
										established,
										policy,
										execution,
									}),
								);

							// RLS selection belongs to the policy callback after SET LOCAL.
							return runWithTenant(established.tenant, () =>
								!identity && options.tenancy !== 'rls' ? DB.run(database, execute) : execute(),
							);
						}),
					);

				return !identity && options.tenancy === 'rls'
					? ports.policy.run(
							ports.database,
							{ kind: 'tenant', tenantId: established.tenant.id },
							work,
						)
					: work(ports.database);
			},
		);
	};
}
