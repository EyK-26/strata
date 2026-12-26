import { type CsrfTokenOptions, resolveCsrfTokenForRequest } from '../http/csrfToken';
import { type FlashSessionOptions, pullFlash } from '../http/flashSession';
import { currentRequestMeta } from '../http/requestMetaContext';

interface WebLayoutAuthUser {
	id: number;
	email: string;
	/** Absent for an account that is no member of the workspace. */
	role?: string;
	[key: string]: unknown;
}

interface WebLayoutData {
	authUser?: WebLayoutAuthUser | null;
	currentUser?: WebLayoutAuthUser | null;
	csrfToken: string;
	flash: { level: string; message: string } | null;
	[key: string]: unknown;
}

type WebLayoutUserKey = 'authUser' | 'currentUser';

interface WebLayoutDataOptions {
	csrf?: CsrfTokenOptions;
	flash?: FlashSessionOptions;
	userKey?: WebLayoutUserKey;
	extra?:
		| Record<string, unknown>
		| ((
				user: Record<string, unknown> | null,
		  ) => Record<string, unknown> | Promise<Record<string, unknown>>);
}

function layoutUserKey(options: WebLayoutDataOptions): WebLayoutUserKey {
	return options.userKey ?? 'authUser';
}

/** Captures layout configuration for one application. */
function createWebLayoutDataResolver(
	options: WebLayoutDataOptions = {},
): (request?: Request, user?: Record<string, unknown> | null) => Promise<Record<string, unknown>> {
	const scoped = {
		...options,
		csrf: options.csrf ? { ...options.csrf } : undefined,
		flash: options.flash ? { ...options.flash } : undefined,
		extra: typeof options.extra === 'function' ? options.extra : { ...options.extra },
	};

	return (request, user = null) => loadWebLayoutData(request, scoped, user);
}

async function loadWebLayoutData(
	request: Request | undefined,
	resolved: WebLayoutDataOptions,
	user: Record<string, unknown> | null,
): Promise<Record<string, unknown>> {
	const meta = currentRequestMeta();

	const established = request !== undefined && meta.request === request;

	const csrfToken = request
		? resolved.csrf
			? resolveCsrfTokenForRequest(request, resolved.csrf)
			: established
				? (meta.resolveCsrfToken?.() ?? meta.csrfToken ?? '')
				: ''
		: '';

	const flash = request
		? established && meta.flash !== undefined
			? meta.flash
			: resolved.flash
				? pullFlash(request, resolved.flash)
				: null
		: null;

	const userKey = layoutUserKey(resolved);

	const extra =
		typeof resolved.extra === 'function' ? await resolved.extra(user) : (resolved.extra ?? {});

	return {
		[userKey]: user,
		workspace: established ? (meta.presentation?.workspace ?? null) : null,
		csrfToken,
		flash,
		cspNonce: established ? (meta.resolveCspNonce?.() ?? '') : '',
		...extra,
	};
}

export type { WebLayoutAuthUser, WebLayoutData, WebLayoutDataOptions, WebLayoutUserKey };
export { createWebLayoutDataResolver };
