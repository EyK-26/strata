import type { AuthUser } from '../auth/authContext';
import type { OrganizationMemberRole } from '../contracts/membership';
import type { HttpError } from '../errors/http';
import { createAsyncContextStore } from '../runtime/asyncContextStore';
import type { WebErrorView } from '../view/webErrorView';

import type { FormRequestOptions, RefusedPost } from './formState';

/** Return the JSON body for a framework error; response status and headers remain owned. */
type JsonErrorRenderer = (
	error: Readonly<Pick<HttpError, 'status' | 'message' | 'details' | 'code'>>,
	request: Request,
) => unknown;

type RequestMeta = {
	/** Client address resolved once at entry from the socket peer and the trusted proxies. */
	ipAddress: string | null;
	/** Immediate socket peer recorded by the transport; never a forwarded client header. */
	peerAddress?: string | null;
	/** The socket peer is a listed trusted proxy, so its X-Forwarded-Host may be believed. */
	forwardedHostTrusted?: boolean;
	userAgent: string | null;
	request?: Request;
	/** The web transport is enforcing the selected route's body limit. */
	transportBodyLimitEnforced?: boolean;
	/** The transport owns the final access entry when it can answer before application work settles. */
	transport?: {
		status?: 413 | 499 | 504;
		phase?: 'handler' | 'metadata' | 'business' | 'identity-operation';
		log?: (status: number, durationMs: number, phase?: string) => void;
		observe?: (status: number, durationMs: number) => void;
		/** What a refused form post leaves for the response that redirects back to its page. */
		refusedPost?: RefusedPost;
	};
	/** Canonical correlation identity shared by response policies and logging. */
	requestId?: string;
	/** Registered route template; never a URL supplied by the client. */
	routeTemplate?: string;
	/** The declared verb a form post runs as (`?_method=PUT`); absent on every other request. */
	formMethod?: string;
	/** Request-local diagnostic receipt; preserved through metadata copies, never authority. */
	logCorrelation?: { tenantId?: number };
	/** Display snapshot and deferred browser cookie cleanup. Never an authorization source. */
	presentation?: {
		user?: AuthUser | null;
		workspace?: {
			id: number;
			slug: string;
			role: OrganizationMemberRole | null;
			effectiveRole: OrganizationMemberRole | null;
		};
		expiredSession?: { readonly name: string; readonly expiredHeader: string };
		/** Replaces the page policy of the response that set it. */
		contentSecurityPolicy?: string;
		/** The request was refused because the account is not yet a member of the workspace. */
		membershipRequired?: boolean;
	};
	/** API error contracts take precedence over client content negotiation. */
	errorFormat?: 'json' | 'web';
	jsonErrorRenderer?: JsonErrorRenderer;
	/** The route declares the SCIM protocol for its error envelope. */
	scim?: boolean;
	/** Captured owner policy; carried only within this request. */
	webErrorView?: WebErrorView;
	viewsEnabled?: boolean;
	webErrorsProduction?: boolean;
	/** Set only for a local or development application: unexpected failures are described. */
	developmentErrors?: { readonly root: string };
	flash?: { level: string; message: string } | null;
	/** How a web route signs the message of its redirect. */
	flashOptions?: import('./flashSession').FlashSessionOptions;
	/** How this application answers a refused form post; absent where it renders no pages. */
	forms?: FormRequestOptions;
	csrfToken?: string;
	/** Request-owned demand accessor; only a form or token response consumes it. */
	resolveCsrfToken?: () => string;
	/** Generated once on demand. Views and the final HTML policy share the same nonce. */
	resolveCspNonce?: () => string;
};

const requestMetaContext = createAsyncContextStore<RequestMeta>('@getstrata/requestMetaContext');

function runWithRequestMeta<T>(meta: RequestMeta, callback: () => T): T;
function runWithRequestMeta<T>(meta: RequestMeta, callback: () => T | Promise<T>): T | Promise<T>;
function runWithRequestMeta<T>(meta: RequestMeta, callback: () => T): T {
	return requestMetaContext.run(meta, callback);
}

function currentRequestMeta(): RequestMeta {
	return (
		requestMetaContext.getStore() ?? {
			ipAddress: null,
			userAgent: null,
		}
	);
}

/** The declared verb of the route that runs: the one throttles, metrics and logs record. */
function requestMethod(request: Request): string {
	return currentRequestMeta().formMethod ?? request.method;
}

/** Resolve the current HTML policy nonce only when a renderer needs one. */
export function currentCspNonce(): string | undefined {
	return currentRequestMeta().resolveCspNonce?.();
}

/**
 * A client-supplied id is only a correlation hint: it flows into logs, traces and execution
 * envelopes, so anything but a short token (empty, oversized or free text) is replaced.
 */
// Visible ASCII except `"` and `\`: covers UUIDs, base64 and vendor trace ids, never spaces,
// control characters or quoting that would break a header or a log line.
const CLIENT_REQUEST_ID = /^[!#-[\]-~]{1,200}$/;

function clientRequestId(request: Request): string | undefined {
	const value = request.headers.get('x-request-id');

	return value !== null && CLIENT_REQUEST_ID.test(value) ? value : undefined;
}

function resolveRequestId(request: Request): string {
	const meta = requestMetaContext.getStore();

	return (
		(meta?.request === request ? meta.requestId : undefined) ??
		clientRequestId(request) ??
		crypto.randomUUID()
	);
}

export type { JsonErrorRenderer, RequestMeta };
export {
	currentRequestMeta,
	requestMetaContext,
	requestMethod,
	resolveRequestId,
	runWithRequestMeta,
};
