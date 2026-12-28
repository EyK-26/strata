import { isIP } from 'node:net';

import { ForbiddenError } from '../errors/http';
import { publicWorkspaceAuthority } from '../workspace/publicWorkspaceHost';

function parseAuthority(authority: string | null, protocol: string): string | null {
	if (!authority || authority.endsWith(':') || /[\s\\/@?#%,*]/.test(authority)) {
		return null;
	}

	try {
		const url = new URL(`${protocol}//${authority}`);

		const hostname = url.hostname.replace(/\.$/, '');

		const ip = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;

		if (
			!isIP(ip) &&
			(hostname.length > 253 ||
				!hostname
					.split('.')
					.every(
						(label) =>
							label.length > 0 &&
							label.length <= 63 &&
							/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
					))
		) {
			return null;
		}

		return url.host;
	} catch {
		return null;
	}
}

function parseOrigin(value: unknown, allowRootPath: boolean): string | null {
	if (typeof value !== 'string' || value !== value.trim()) {
		return null;
	}

	const match = /^(https?):\/\/([^/?#]+)(\/?)$/i.exec(value);

	if (!match || (!allowRootPath && match[3])) {
		return null;
	}

	const protocol = `${match[1]?.toLowerCase()}:`;

	const host = parseAuthority(match[2] ?? null, protocol);

	return host ? `${protocol}//${host}` : null;
}

/** Explicit target policy only. Forwarding headers never select an origin or approve a host. */
function createCsrfOriginPolicy(value: unknown) {
	const origin = parseOrigin(value, true);

	if (!origin) {
		throw new TypeError(
			'CSRF targetOrigin must be a single HTTP(S) origin without credentials, path, query, fragment or wildcard.',
		);
	}

	const target = new URL(origin);

	return {
		acceptsSourceOrigin(source: string | null): boolean {
			return parseOrigin(source, false) === origin;
		},
		assertHost(request: Request): void {
			let url: URL;

			try {
				url = new URL(request.url);
			} catch {
				throw new ForbiddenError('Unrecognized request host.');
			}

			if (
				!/^https?:$/.test(url.protocol) ||
				url.username ||
				url.password ||
				parseAuthority(url.host, target.protocol) !== target.host ||
				parseAuthority(request.headers.get('host'), target.protocol) !== target.host
			) {
				throw new ForbiddenError('Unrecognized request host.');
			}
		},
	};
}

/** The public origin of the host the request was sent to, as the workspace lookup reads it. */
interface RequestOrigins {
	/** With APP_URL's port, as the links of a workspace are built: a proxy may pass on another. */
	readonly linked: string;
	/** With the port the request names. */
	readonly sent: string;
}

/** Both under APP_URL's scheme, which TLS offload hides from the request; null for no host. */
function requestOrigins(appOrigin: string, request: Request): RequestOrigins | null {
	const linked = new URL(appOrigin);

	const sent = parseOrigin(`${linked.protocol}//${publicWorkspaceAuthority(request)}`, false);

	if (sent === null) {
		return null;
	}

	linked.hostname = new URL(sent).hostname;

	return { linked: linked.origin, sent };
}

/** Which origins a cookie request may come from. */
interface CsrfSourceOrigins {
	/** The one public origin; nothing else is accepted. */
	readonly targetOrigin?: string | undefined;
	/** Accepted besides the request's own origin, so forms work behind TLS offload. */
	readonly appOrigin?: string | undefined;
	/**
	 * The hosts each serve a workspace of their own: `appOrigin` gives the scheme and port, and
	 * only the hostname of the request is accepted, so no host posts to another.
	 */
	readonly ownHostOnly?: boolean | undefined;
}

function createCsrfSourceCheck({ targetOrigin, appOrigin, ownHostOnly }: CsrfSourceOrigins) {
	if (targetOrigin !== undefined) {
		const target = createCsrfOriginPolicy(targetOrigin);

		return (_request: Request, source: string | null) => target.acceptsSourceOrigin(source);
	}

	const app = appOrigin === undefined ? undefined : createCsrfOriginPolicy(appOrigin);

	if (ownHostOnly && appOrigin !== undefined) {
		return (request: Request, source: string | null) => {
			const own = requestOrigins(appOrigin, request);

			const origin = parseOrigin(source, false);

			return own !== null && (origin === own.linked || origin === own.sent);
		};
	}

	return (request: Request, source: string | null) =>
		(source !== null &&
			URL.canParse(source) &&
			new URL(source).origin === new URL(request.url).origin) ||
		app?.acceptsSourceOrigin(source) === true;
}

export type { CsrfSourceOrigins };
export { createCsrfOriginPolicy, createCsrfSourceCheck, requestOrigins };
