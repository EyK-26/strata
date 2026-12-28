import { AsyncLocalStorage } from 'node:async_hooks';

import { isTokenCredential } from '#core/auth/authContext';
import { establishedAuthReader, runWithEstablishedAuth } from '#core/auth/authReader';
import { CredentialAdmissionError } from '#core/auth/basicAuthGuard';
import { absentAuth, type AuthOutcome, validatedAuthOutcome } from '#core/auth/guard';
import { runWithMembershipSnapshot } from '#core/auth/membershipContext';
import { withheldRole } from '#core/auth/withheldRole';
import type { ExecutionPersistence, PersistenceInvocation } from '#core/contracts/persistence';
import { DB } from '#core/database/model';
import {
	BadRequestError,
	ForbiddenError,
	type HttpError,
	InternalServerError,
	InvalidCredentialsError,
	NOT_A_MEMBER,
} from '#core/errors/http';
import { receiveBody } from '#core/http/bodySizeLimitMiddleware';
import { requestPrefersJson } from '#core/http/contentNegotiation';
import { mapDatabaseHttpError } from '#core/http/databaseError';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import type { RouteRecord } from '#core/openapi/registeredRoute';
import { requiresSignIn } from '#core/openapi/routeLabels';
import {
	type ApplicationConfig,
	type ExecutionContext,
	prepareExecutionMetadata,
} from '#core/runtime/application';
import { createPublicTenantSelector, publicTenantHostname } from '#core/tenant/publicTenantHost';
import {
	DEFAULT_TENANT,
	namesDevelopmentTenant,
	resolveHostTenant,
} from '#core/tenant/requestTenant';
import {
	runWithTenant,
	runWithWorkspaceHost,
	snapshotTenantContext,
	type TenantContext,
} from '#core/tenant/tenantContext';

import { bindScimCredentialRevocation } from './auth/scimLifecycle';
import type { FormCheck, GuestRedirect } from './httpRoutePolicy';
import type {
	BusinessRequestPorts,
	EstablishedRequest,
	HttpPersistenceOptions,
	MetadataPorts,
	RouteEntry,
	VerifiedTenantResolver,
} from './persistenceContracts';

export { HTTP_PERSISTENCE_OPTIONS } from './ownedHttpRoute';

function snapshotAuth(input: AuthOutcome): EstablishedRequest['auth'] {
	const auth = validatedAuthOutcome(input);

	if (auth.status === 'error') {
		// Only a missing database is told: any other reason says something about the credential.
		throw mapDatabaseHttpError(auth.error).status === 503
			? auth.error
			: Object.assign(new InternalServerError(), { cause: auth.error });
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
					...(user.tokenScoped === true ? { tokenScoped: true } : undefined),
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

/**
 * A request to refuse once it has counted against the rate limit: a signed-in one the workspace
 * does not admit, or one whose credential was not accepted, which counts as an anonymous visitor.
 */
type Admission = EstablishedRequest & {
	readonly refusal?: HttpError | undefined;
	/** The refusal says that the session of the request has ended. */
	readonly sessionEnded?: boolean;
};

/**
 * Who the request is in the selected workspace: a member with the role's abilities, or for a
 * user with no active membership what the route's audience says.
 */
function workspaceAccess(
	auth: EstablishedRequest['auth'],
	user: NonNullable<EstablishedRequest['auth']['user']>,
	tenant: TenantContext,
	memberships: EstablishedRequest['memberships'],
	grants: MetadataPorts['workspaceAbilities'],
	audience: RouteRecord['audience'],
): Admission {
	const current = memberships.find((row) => row.organization_id === tenant.id);

	if (!current || !['owner', 'admin', 'member'].includes(current.role)) {
		// A token with abilities was issued in one workspace and reaches no other. One without
		// was issued in none, and stands for its account.
		const scopedToken = user.tokenScoped === true;

		const refused = audience === 'member' || (audience !== 'identity' && scopedToken);

		const refusal = refused
			? new ForbiddenError(
					user.tokenId !== undefined
						? 'This API token does not give access to this workspace. Create one while signed in to this workspace, with the abilities it needs.'
						: NOT_A_MEMBER,
				)
			: undefined;

		const { role: _platformRole, ...account } = user;

		const principal =
			audience === 'visitor' && !refusal
				? { user: null, credentialSource: null }
				: {
						...auth,
						user: Object.freeze({ ...account, abilities: Object.freeze([]) }),
					};

		return Object.freeze({
			auth: Object.freeze(principal),
			tenant,
			memberships: Object.freeze([]),
			refusal,
		});
	}

	const role = user.mfaEnabled && user.emailVerifiedAt ? current.role : 'member';

	const allowed = grants(role);

	const claims = user.abilities ?? [];

	const claimed = (granted: readonly string[]) =>
		isTokenCredential(user, auth.credentialSource)
			? granted.filter((ability) => claims.includes(ability))
			: [...granted];

	const abilities = claimed(allowed);

	// What the member's role would grant them with a second factor and a verified address.
	const withheld =
		role === current.role
			? []
			: claimed(grants(current.role)).filter((ability) => !abilities.includes(ability));

	// A platform role must never become an organization grant. Tenant policies
	// use the selected membership snapshot, including for platform staff.
	const principal = Object.freeze({
		...user,
		role: 'member',
		abilities: Object.freeze(abilities),
		...(role === current.role ? {} : withheldRole(withheld, user)),
	});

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
async function identifyTogether(
	together: NonNullable<MetadataPorts['identify']>,
	lookup: MetadataPorts,
	request: Request,
) {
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

/** What the kernel composed around the work of a route, which the record cannot say. */
export interface RouteAdmission<T extends Request = Request> {
	/** The cross-site form check. A request it refuses is not counted. */
	readonly formCheck?: FormCheck | undefined;
	/** Set on a guest route. */
	readonly guestRedirect?: GuestRedirect | undefined;
	readonly limit?:
		| {
				readonly admit: (request: T) => Promise<Response | undefined>;
				/** What a browser is shown instead of the refusal, on an identity route. */
				readonly page?: RouteEntry<T> | undefined;
		  }
		| undefined;
	readonly verifiedTenant?: VerifiedTenantResolver<T> | undefined;
}

/** What every request of the application is identified with. */
interface IdentificationSetup {
	readonly options: HttpPersistenceOptions;
	readonly invalidSessionCookie: HttpPersistenceOptions['invalidSessionCookie'];
	readonly developmentHeaders: {
		readonly production: boolean;
		readonly allowDevHeaders: boolean;
	};
	readonly selectPublic: ReturnType<typeof createPublicTenantSelector> | undefined;
}

/**
 * Who a request is and in which workspace, read in the metadata invocation. A response answers
 * the request at once.
 */
async function identify<T extends Request>(
	setup: IdentificationSetup,
	ports: ExecutionPersistence,
	request: T,
	record: RouteRecord,
	{ guestRedirect, verifiedTenant }: RouteAdmission<T>,
): Promise<Admission | Response> {
	const meta = currentRequestMeta();

	const { presentation } = meta;

	const { invalidSessionCookie } = setup;

	if (verifiedTenant) {
		const tenantId = await verifiedTenant(request, ports);

		if (tenantId instanceof Response) {
			return tenantId;
		}

		if (!Number.isSafeInteger(tenantId) || tenantId < 1) {
			throw new Error('Verified tenant route must resolve a positive workspace id.');
		}

		const tenant =
			setup.options.tenancy === 'rls'
				? await setup.options.metadata(ports).tenant(tenantId)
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

	if (record.audience === 'scim') {
		if (!setup.options.scim) {
			throw new Error('Explicit SCIM metadata authentication is required.');
		}

		const tenant = await setup.options.scim(request, ports.database);

		if (tenant instanceof Response) {
			return tenant;
		}

		return Object.freeze({
			auth: Object.freeze({ user: null, credentialSource: 'bearer' as const }),
			memberships: Object.freeze([]),
			tenant: snapshotTenant(tenant),
		});
	}

	const lookup = setup.options.metadata(ports);

	const together = lookup.identify
		? await identifyTogether(lookup.identify, lookup, request)
		: undefined;

	let outcome = together?.outcome ?? validatedAuthOutcome(await lookup.authenticate(request));

	if (
		outcome.status === 'error' &&
		outcome.credentialSource === 'basic' &&
		outcome.error instanceof CredentialAdmissionError
	) {
		return outcome.error.response;
	}

	let refusal: Admission['refusal'];

	let sessionEnded = false;

	if (
		outcome.status === 'invalid' &&
		outcome.credentialSource === 'session' &&
		invalidSessionCookie &&
		request.headers
			.get('cookie')
			?.split(';')
			.some((part) => part.trim().startsWith(`${invalidSessionCookie.name}=`))
	) {
		// A page clears the cookie with any answer. For JSON only the refusal does, so that
		// no answer before it turns the next write of the user into a guest's.
		if (meta.errorFormat === 'json') {
			refusal = new InvalidCredentialsError();
			sessionEnded = true;
		} else if (presentation) {
			presentation.expiredSession = invalidSessionCookie;
		}

		outcome = absentAuth;
	}

	if (outcome.status === 'invalid') {
		refusal = new InvalidCredentialsError();
		outcome = absentAuth;
	}

	let auth = together?.auth ?? snapshotAuth(outcome);

	const { tokens } = record;

	if (
		(tokens === 'refuse' || tokens === 'ignore') &&
		auth.user &&
		isTokenCredential(auth.user, auth.credentialSource)
	) {
		if (tokens === 'refuse') {
			throw new ForbiddenError(
				'This route does not accept API tokens.',
				undefined,
				'credential_not_supported',
			);
		}

		// A browser never adds a bearer token on its own, so the caller still needs no
		// CSRF token. The response is not for a shared cache, as for any credential.
		auth = Object.freeze({
			user: null,
			credentialSource: auth.credentialSource === 'bearer' ? 'bearer' : null,
		});

		if (presentation) {
			presentation.privateResponse = true;
		}
	}

	const workspace = setup.options.tenancy === 'rls';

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
		setup.options.tenancy === 'none'
			? snapshotTenant(DEFAULT_TENANT)
			: await resolveHostTenant(
					request,
					setup.developmentHeaders,
					resolveTenant,
					setup.selectPublic,
				);

	if (
		auth.user &&
		lookup.admitWorkspaceCredential?.(request, tenant.id, auth.credentialSource) === false
	) {
		auth = snapshotAuth(absentAuth);
	}

	// A guest route serves anonymous visitors alone: nothing of it runs for anyone else.
	if (guestRedirect && auth.user) {
		return Response.redirect(await guestRedirect(auth.user), 302);
	}

	// Name the signed-in visitor before anything below can refuse the request, so its
	// error page keeps the signed-in header. No role or grant is shown yet.
	if (presentation && auth.user) {
		presentation.user = Object.freeze({ ...auth.user, role: undefined, abilities: [] });
	}

	const memberships = auth.user
		? (together?.memberships ?? (await lookup.memberships(auth.user)))
		: [];

	const workspaceHostname =
		workspace && setup.selectPublic && !namesDevelopmentTenant(request, setup.developmentHeaders)
			? publicTenantHostname(request)
			: undefined;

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

		const selected = workspaceAccess(
			auth,
			auth.user,
			tenant,
			memberships,
			lookup.workspaceAbilities,
			record.audience,
		);

		// An identity-only token can report its holder's membership without carrying
		// any membership grants. A scoped token likewise keeps its issuing host boundary.
		const accountMemberships =
			record.audience === 'identity' &&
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
		refusal,
		sessionEnded,
	});
}

/** The established user as the principal of the business invocation. */
function principalClaims(user: EstablishedRequest['auth']['user']) {
	if (!user) {
		return undefined;
	}

	const claims: Record<string, string | number | boolean | readonly string[] | null> = {};

	for (const [key, value] of Object.entries(user)) {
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

	return claims;
}

/** Run the route inside the business invocation, with the established identity around it. */
function enter<T extends Request>(
	ports: ExecutionPersistence,
	execution: ExecutionContext | undefined,
	tenancy: HttpPersistenceOptions['tenancy'],
	request: T,
	established: Admission,
	record: RouteRecord,
	entry: RouteEntry<T>,
) {
	const identity = record.audience === 'identity';

	const scim = record.audience === 'scim';

	const { transport } = currentRequestMeta();

	const policy: import('#core/contracts/persistence').ScopedPolicy = Object.freeze<
		import('#core/contracts/persistence').ScopedPolicy
	>({
		// Async so that a refused policy rejects instead of throwing.
		run: async (selected, mode, work) => {
			if (mode.kind !== (identity ? 'identifier' : 'tenant')) {
				throw new Error(
					identity
						? 'Identity routes allow only the declared identifier database policy.'
						: 'Business routes allow only their established tenant database policy.',
				);
			}

			return ports.policy.run(selected, mode, work);
		},
	});

	if (scim && tenancy === 'rls') {
		bindScimCredentialRevocation(policy, ports.policy, established.tenant.id);
	}

	const { tenant, workspaceHostname: host } = established;

	const within = <R>(scoped: () => R | Promise<R>) =>
		runWithEstablishedAuth(request, established.auth, () =>
			runWithMembershipSnapshot(established.memberships, () =>
				runWithTenant(
					tenant,
					host === undefined ? scoped : () => runWithWorkspaceHost(tenant.id, host, scoped),
				),
			),
		);

	const outside = AsyncLocalStorage.snapshot();

	const run: Parameters<RouteEntry<T>>[1] = (work) => {
		if (transport) {
			transport.phase = identity ? 'identity-operation' : 'business';
		}

		const execute = (database: BusinessRequestPorts['database']) =>
			work(
				request,
				Object.freeze({
					database,
					auth: establishedAuthReader,
					established,
					policy,
					execution,
				}),
			);

		if (identity) {
			return execute(ports.database);
		}

		if (tenancy === 'none') {
			return DB.run(ports.database, () => execute(ports.database));
		}

		// What follows the commit, such as a job of the inline queue, belongs to no visitor.
		const presented = currentRequestMeta();

		return outside(() =>
			ports.policy.run(ports.database, { kind: 'tenant', tenantId: tenant.id }, (database) =>
				within(() => runWithRequestMeta(presented, () => execute(database))),
			),
		);
	};

	// No transaction or connection waits for the client to send the rest of a body.
	const open: typeof run = (work) => {
		const arriving = receiveBody(request);

		if (!arriving) {
			return run(work);
		}

		if (transport) {
			transport.phase = 'body';
		}

		return arriving.then(() => run(work));
	};

	return within(() => entry(request, open));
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

	/** What the request is refused for. The cookie of an ended session goes with the answer that says so. */
	const refusalOf = ({ refusal, sessionEnded }: Admission) => {
		const { presentation } = currentRequestMeta();

		if (sessionEnded && invalidSessionCookie && presentation) {
			presentation.expiredSession = invalidSessionCookie;
		}

		return refusal;
	};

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

	// The record belongs to one route of this kernel. Keep one validated descriptor
	// per live record, even when the same handler serves multiple templates.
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

	const developmentHeaders = Object.freeze({
		production: options.production,
		allowDevHeaders: options.allowTenantDevHeaders,
	});

	const selectPublic = options.publicTenancy
		? createPublicTenantSelector(options.publicTenancy)
		: undefined;

	const setup: IdentificationSetup = {
		options,
		invalidSessionCookie,
		developmentHeaders,
		selectPublic,
	};

	return async <T extends Request>(
		request: T,
		entry: RouteEntry<T>,
		record: RouteRecord,
		admission: RouteAdmission<T> = {},
	): Promise<Response> => {
		const meta = currentRequestMeta();

		const { requestId: externalId, presentation, transport } = meta;

		const { verifiedTenant } = admission;

		const identity = record.audience === 'identity';

		const scim = record.audience === 'scim';

		if (transport) {
			transport.phase = 'metadata';
		}

		if (presentation) {
			presentation.privateResponse = requiresSignIn(record);
		}

		const routeTemplate = meta.routeTemplate ?? '';

		const established: Admission | Response =
			anonymous &&
			!verifiedTenant &&
			!scim &&
			!request.headers.has('authorization') &&
			!request.headers.has('cookie') &&
			!request.headers.has('x-authenticated-user-id')
				? anonymous
				: await invoke(
						{
							kind: 'request',
							externalId,
							signal: request.signal,
							metadata: snapshotFor(record, routeTemplate, null, 'metadata'),
							actor: { kind: 'system', policy: 'http.identity-metadata' },
						},
						(ports) => identify(setup, ports, request, record, admission),
					);

		if (established instanceof Response) {
			return established;
		}

		if (presentation) {
			// A non-member served as a guest keeps the signed-in header of its pages.
			presentation.user = established.auth.user ?? presentation.user ?? null;

			if (options.tenancy === 'rls' && established.auth.user && !established.refusal) {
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

		const { formCheck, limit } = admission;

		// Ahead of the limit, so a request the form check refuses is not counted. A refused
		// `Authorization` credential is the one exception: that request is refused for it, and counts.
		const refusedAuthorization =
			established.refusal && !established.auth.user && request.headers.has('authorization');

		if (formCheck && !refusedAuthorization) {
			try {
				const checked = formCheck(request, established.auth);

				if (checked) {
					await checked;
				}
			} catch (error) {
				// A client that is told to fetch a new form token sends its request again as a guest:
				// one whose session has ended is told that instead.
				throw established.sessionEnded ? refusalOf(established) : error;
			}
		}

		// Count the request once its identity and tenant are known, before the business
		// invocation opens a transaction: a refused request costs no tenant work.
		const refused = limit
			? await runWithEstablishedAuth(request, established.auth, () =>
					runWithTenant(established.tenant, () => limit.admit(request)),
				)
			: undefined;

		const page = refused?.status === 429 && !requestPrefersJson(request) ? limit?.page : undefined;

		if (refused && !page) {
			return refused;
		}

		if (established.refusal) {
			throw refusalOf(established);
		}

		const claims = principalClaims(established.auth.user);

		return invoke(
			{
				kind: 'request',
				externalId,
				signal: request.signal,
				metadata:
					!verifiedTenant && !identity
						? snapshotFor(record, routeTemplate, established.auth.credentialSource)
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
			(ports, execution) =>
				enter(ports, execution, options.tenancy, request, established, record, page ?? entry),
		);
	};
}
