import type { AuthUser, CredentialSource } from '#core/auth/authContext';
import type { AuthOutcome } from '#core/auth/guard';
import type { ExecutionContext } from '#core/contracts/application';
import type { WorkspaceRole } from '#core/contracts/membership';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';

export type {
	EstablishedDatabasePolicy,
	ExecutionPersistence,
	PersistenceInvocation,
	ScopedPolicy,
	SelectedSession,
} from '#core/contracts/persistence';

import type { ExecutionPersistence } from '#core/contracts/persistence';

type AuthResolution = Readonly<{
	user: AuthUser | null;
	credentialSource: CredentialSource;
}>;

export interface EstablishedRequest {
	readonly auth: AuthResolution;
	readonly workspace: WorkspaceContext;
	readonly workspaceMembershipRole?: WorkspaceRole;
	readonly workspaceHostname?: string;
	readonly memberships: readonly Readonly<{
		workspace_id: number;
		role: WorkspaceRole;
	}>[];
}

export interface MetadataPorts {
	authenticate(request: Request): Promise<AuthOutcome>;
	/** Apply workspace authentication policy after the approved workspace has been selected. */
	admitWorkspaceCredential?(
		request: Request,
		workspaceId: number,
		source: CredentialSource,
	): boolean;
	/**
	 * The abilities of a workspace role. Under row-level security every signed-in request is
	 * authorized against the selected workspace's current membership.
	 */
	workspaceAbilities(role: WorkspaceRole): readonly string[];
	memberships(user: AuthUser): Promise<EstablishedRequest['memberships']>;
	workspace(id: number): Promise<WorkspaceContext | null>;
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

import type { AuthReader } from '#core/auth/authReader';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import type { WorkspaceSelection } from '#core/workspace/publicWorkspaceHost';

export interface BusinessRequestPorts {
	readonly execution?: ExecutionContext;
	readonly database: DatabaseSession | TransactionSession;
	readonly auth: AuthReader;
	readonly policy: import('#core/contracts/persistence').ScopedPolicy;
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

/**
 * A route answers what the request alone decides, then opens its work. The body has arrived
 * before `open` takes a connection.
 */
export type RouteEntry<TRequest extends Request = Request> = (
	request: TRequest,
	open: (work: BusinessRouteHandler<TRequest>) => Response | Promise<Response>,
) => Response | Promise<Response>;

/** Request metadata available before admission to the authentication and persistence pipeline. */
export interface BeforeAuthenticationRequest {
	readonly method: string;
	readonly url: string;
	readonly signal: AbortSignal;
	readonly headers: Readonly<Pick<Headers, 'get' | 'has'>>;
}

export interface ApplicationHttpExtensions {
	/** Observe request metadata or throw an HTTP error before authentication. */
	readonly beforeAuthentication?: (request: BeforeAuthenticationRequest) => void | Promise<void>;
	/** Customize the JSON body of framework HTTP errors. */
	readonly renderError?: import('#core/http/requestMetaContext').JsonErrorRenderer;
}

export interface HttpPersistenceOptions {
	readonly extensions?: ApplicationHttpExtensions;
	readonly authEvents?: import('#core/security/securityEvents').AuthEvents;
	readonly metadata: MetadataFactory;
	readonly features?: Readonly<{
		emailVerificationRequired: boolean;
		viewsEnabled: boolean;
		etagEnabled?: boolean;
		sessionEnabled?: boolean;
		tokenEnabled?: boolean;
		basicEnabled?: boolean;
	}>;
	readonly intendedUrl?: import('#core/auth/intendedUrlCookie').IntendedUrlCookieOptions;
	readonly flash?: import('#core/http/flashSession').FlashSessionOptions;
	readonly cookies?: import('#core/http/cookieJar').CookieJarOptions;
	/** Expire only a supplied cookie rejected by the session authenticator; never retries as guest. */
	readonly invalidSessionCookie?: Readonly<{ name: string; expiredHeader: string }>;
	readonly responsePolicy?: Readonly<{
		securityHeaders?: import('#core/http/contentSecurityPolicy').ContentSecurityPolicyOptions;
		cors?: import('#core/http/corsMiddleware').CorsOptions;
		maxBodyBytes?: number;
		rateLimitPerMinute?: number;
		/** Bounds of the in-memory throttle store used when no Redis URL is configured. */
		memoryThrottle?: import('#core/http/memoryThrottleMiddleware').MemoryThrottleStoreOptions;
		namespace?: string;
		loginRateLimit?: import('./rateLimit').LoginRateLimitConfig;
		registerRateLimit?: import('./rateLimit').LoginRateLimitConfig;
	}>;
	readonly csrf?: import('#core/http/csrfProtection').CsrfOptions;
	readonly scim?: (
		request: Request,
		database: DatabaseSession,
	) => Promise<WorkspaceContext | Response>;
	readonly workspaces: boolean;
	readonly production: boolean;
	readonly allowWorkspaceDevHeaders: boolean;
	readonly workspaceSelection?: WorkspaceSelection;
	readonly signatureSecret?: string;
	readonly passwordConfirmation?: import('#core/auth/passwordConfirmCookie').PasswordConfirmReadOptions;
}

/** Verifies an external request and returns its workspace id (or a terminal response). */
export type VerifiedWorkspaceResolver<T extends Request = Request> = (
	request: T,
	ports: ExecutionPersistence,
) => Promise<number | Response>;
