import { createAsyncContextStore } from '../runtime/asyncContextStore';
import type { WebErrorView } from '../view/webErrorView';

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
	/** Canonical correlation identity shared by response policies and logging. */
	requestId?: string;
	/** Registered route template; never a URL supplied by the client. */
	routeTemplate?: string;
	/** Request-local diagnostic receipt; preserved through metadata copies, never authority. */
	logCorrelation?: { tenantId?: number };
	/** API error contracts take precedence over client content negotiation. */
	errorFormat?: 'json';
	/** Captured owner policy; carried only within this request. */
	webErrorView?: WebErrorView;
	viewsEnabled?: boolean;
	webErrorsProduction?: boolean;
	flash?: { level: string; message: string } | null;
	csrfToken?: string;
	/** Request-owned demand accessor; only a form or token response consumes it. */
	resolveCsrfToken?: () => string;
	cspNonce?: string;
};

const requestMetaContext = createAsyncContextStore<RequestMeta>('@getstrata/requestMetaContext');

function runWithRequestMeta<T>(meta: RequestMeta, callback: () => T | Promise<T>): T | Promise<T> {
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
	const meta = currentRequestMeta();

	return (
		(meta.request === request ? meta.requestId : undefined) ??
		clientRequestId(request) ??
		crypto.randomUUID()
	);
}

export type { RequestMeta };
export { currentRequestMeta, requestMetaContext, resolveRequestId, runWithRequestMeta };
