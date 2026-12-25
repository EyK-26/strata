import type { AuthUser, CredentialSource } from '@getstrata/core/auth/authContext';
import type { AuthOutcome } from '@getstrata/core/auth/guard';
import type { ExecutionContext } from '@getstrata/core/contracts/application';
import type { OrganizationMemberRole } from '@getstrata/core/contracts/membership';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';

export type {
	EstablishedDatabasePolicy,
	ExecutionPersistence,
	PersistenceInvocation,
	ScopedPolicy,
	SelectedSession,
} from '@getstrata/core/contracts/persistence';

import type { ExecutionPersistence } from '@getstrata/core/contracts/persistence';

export type AuthResolution = Readonly<{
	user: AuthUser | null;
	credentialSource: CredentialSource;
}>;

export interface EstablishedRequest {
	readonly auth: AuthResolution;
	readonly tenant: TenantContext;
	readonly workspaceMembershipRole?: OrganizationMemberRole;
	readonly workspaceHostname?: string;
	readonly memberships: readonly Readonly<{
		organization_id: number;
		role: OrganizationMemberRole;
	}>[];
}

export interface MetadataPorts {
	authenticate(request: Request): Promise<AuthOutcome>;
	/** Apply workspace authentication policy after the approved tenant has been selected. */
	admitWorkspaceCredential?(request: Request, tenantId: number, source: CredentialSource): boolean;
	/**
	 * The abilities of a workspace role. Under row-level security every signed-in request is
	 * authorized against the selected workspace's current membership.
	 */
	workspaceAbilities(role: OrganizationMemberRole): readonly string[];
	memberships(user: AuthUser): Promise<EstablishedRequest['memberships']>;
	tenant(id: number): Promise<TenantContext | null>;
	/**
	 * Runs one request's `authenticate` and `memberships` calls in one transaction when the
	 * credential allows it. Absent where each lookup opens its own.
	 */
	identify?<T>(request: Request, lookups: () => Promise<T>): Promise<T>;
}

export interface MetadataFactory {
	(ports: ExecutionPersistence): MetadataPorts;
	/** Only built-in header and cookie guards can conclude absence before opening persistence. */
	readonly standardCredentials?: true;
}

import type { AuthReader } from '@getstrata/core/auth/authReader';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';

export interface BusinessRequestPorts {
	readonly execution?: ExecutionContext;
	readonly database: DatabaseSession | TransactionSession;
	readonly auth: AuthReader;
	readonly policy: import('@getstrata/core/contracts/persistence').ScopedPolicy;
	readonly established: EstablishedRequest;
}

/** The database selected for a record action, including its workspace scope. */
export interface RecordPolicyContext {
	readonly database: BusinessRequestPorts['database'];
}

export type BusinessRouteHandler<TRequest extends Request = Request> = (
	request: TRequest,
	ports: BusinessRequestPorts,
) => Response | Promise<Response>;

/** Request metadata available before admission to the authentication and persistence pipeline. */
export interface BeforeAuthenticationRequest {
	readonly method: string;
	readonly url: string;
	readonly signal: AbortSignal;
	readonly headers: Readonly<Pick<Headers, 'get' | 'has'>>;
}

export interface ApplicationHttpExtensions {
	/** Local, bounded timings only. The application must keep its own inspector handle. */
	readonly inspector?: import('./localInspector').LocalInspector;
	/** Observe request metadata or throw an HTTP error before authentication. */
	readonly beforeAuthentication?: (request: BeforeAuthenticationRequest) => void | Promise<void>;
	/** Customize the JSON body of framework HTTP errors. */
	readonly renderError?: import('@getstrata/core/http/requestMetaContext').JsonErrorRenderer;
}

export interface HttpPersistenceOptions {
	readonly extensions?: ApplicationHttpExtensions;
	readonly authEvents?: import('@getstrata/core/security/securityEvents').AuthEvents;
	readonly metadata: MetadataFactory;
	readonly features?: Readonly<{
		emailVerificationRequired: boolean;
		viewsEnabled: boolean;
		publicReadsEnabled: boolean;
		etagEnabled?: boolean;
		sessionEnabled?: boolean;
		tokenEnabled?: boolean;
		jwtEnabled?: boolean;
		basicEnabled?: boolean;
	}>;
	readonly intendedUrl?: import('@getstrata/core/auth/intendedUrlCookie').IntendedUrlCookieOptions;
	readonly flash?: import('@getstrata/core/http/flashSession').FlashSessionOptions;
	/** Expire only a supplied cookie rejected by the session authenticator; never retries as guest. */
	readonly invalidSessionCookie?: Readonly<{ name: string; expiredHeader: string }>;
	readonly responsePolicy?: Readonly<{
		securityHeaders?: import('@getstrata/core/http/contentSecurityPolicy').ContentSecurityPolicyOptions;
		cors?: import('@getstrata/core/http/corsMiddleware').CorsOptions;
		maxBodyBytes?: number;
		rateLimitPerMinute?: number;
		/** Bounds of the in-memory throttle store used when no Redis URL is configured. */
		memoryThrottle?: import('@getstrata/core/http/memoryThrottleMiddleware').MemoryThrottleStoreOptions;
		namespace?: string;
		loginRateLimit?: import('./rateLimit').LoginRateLimitConfig;
		registerRateLimit?: import('./rateLimit').LoginRateLimitConfig;
	}>;
	readonly csrf?: import('@getstrata/core/http/csrfMiddleware').CsrfOptions;
	readonly scim?: (
		request: Request,
		database: DatabaseSession,
	) => Promise<TenantContext | Response>;
	readonly tenancy: 'none' | 'rls';
	readonly production: boolean;
	readonly allowTenantDevHeaders: boolean;
	readonly publicTenancy?: PublicTenancyOptions;
	readonly signatureSecret?: string;
	readonly passwordConfirmation?: import('@getstrata/core/auth/passwordConfirmCookie').PasswordConfirmReadOptions;
}

export type IdentityPolicyMode = 'identifier';

/** Verifies an external request and returns its workspace id (or a terminal response). */
export type VerifiedTenantResolver<T extends Request = Request> = (
	request: T,
	ports: ExecutionPersistence,
) => Promise<number | Response>;
