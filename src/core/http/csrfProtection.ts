import {
	type CredentialSource,
	currentAuthUser,
	currentCredentialSource,
} from '../auth/authContext';
import { ForbiddenError } from '../errors/http';

import {
	createCsrfOriginPolicy,
	createCsrfSourceCheck,
	type CsrfSourceOrigins,
} from './csrfOriginPolicy';
import {
	CSRF_MISMATCH_CODE,
	csrfCookieName,
	type CsrfTokenOptions,
	readSubmittedCsrfTokenFromBody,
	resolveCsrfToken,
	verifyCsrfToken,
} from './csrfToken';
import { currentRequestMeta } from './requestMetaContext';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface CsrfOptions {
	/** Explicit public origin for TLS offload; requires matching URL authority and Host. */
	targetOrigin?: string;
	/** Without `targetOrigin`: see {@link CsrfSourceOrigins.appOrigin}. */
	readonly appOrigin?: string;
	/** Without `targetOrigin`: see {@link CsrfSourceOrigins.ownHostOnly}. */
	readonly ownHostOnly?: boolean;
	readonly token?: CsrfTokenOptions;
	readonly allowDevelopmentHeaders?: boolean;
	/** Supplied only by an explicit route policy, never inferred from its URL. */
	readonly exempt?: boolean;
}

/** Who the request was established as, which decides whether it needs a token at all. */
interface CsrfCaller {
	readonly user: unknown;
	readonly credentialSource: CredentialSource | null;
}

function bypassCredentials(
	{ user, credentialSource: source }: CsrfCaller,
	production: boolean,
	allowDevelopmentHeaders: boolean,
): boolean {
	return (
		source === 'bearer' ||
		source === 'basic' ||
		(source === 'guest' && user !== null && allowDevelopmentHeaders && !production)
	);
}

/** Prepare the demand accessor and its cookie decision together. No token is minted at entry. */
function createCsrfResponsePolicy(options: CsrfOptions) {
	const token = options.token ? Object.freeze({ ...options.token }) : undefined;

	const exempt = options.exempt === true;

	const allowDevelopmentHeaders = options.allowDevelopmentHeaders === true;

	const targetOrigin = options.targetOrigin;

	const policy = targetOrigin === undefined ? undefined : createCsrfOriginPolicy(targetOrigin);

	return (request: Request) => {
		if (exempt) {
			return;
		}

		let resolved: { token: string; cookie?: string } | undefined;

		const demand = () => {
			if (!token) {
				throw new TypeError('Explicit CSRF token configuration is required.');
			}

			policy?.assertHost(request);

			if (!resolved) {
				const issued = resolveCsrfToken(request, token);

				resolved = bypassCredentials(
					{ user: currentAuthUser(), credentialSource: currentCredentialSource() },
					token.production,
					allowDevelopmentHeaders,
				)
					? { token: issued.token }
					: issued;
			}

			const current = currentRequestMeta();

			if (current.request === request) {
				current.csrfToken = resolved.token;
			}

			return resolved.token;
		};

		return {
			demand,
			cookie(headers: Headers): string | undefined {
				if (!token || !resolved?.cookie) {
					return;
				}

				const replaced = headers
					.getSetCookie()
					.some((cookie) => cookie.startsWith(`${csrfCookieName(token)}=`));

				return replaced ? undefined : resolved.cookie;
			},
		};
	};
}

/**
 * The refusals alone, for a caller that already owns the token and its cookie. A promise: the
 * request's body is being read for the token. A refused request throws or rejects.
 */
function createCsrfCheck(options: CsrfOptions) {
	const tokenOptions = options.token ? Object.freeze({ ...options.token }) : undefined;

	const capturedToken = () => {
		if (!tokenOptions) {
			throw new TypeError('Explicit CSRF token configuration is required.');
		}

		return tokenOptions;
	};

	const production = tokenOptions?.production ?? true;

	const allowDevelopmentHeaders = options.allowDevelopmentHeaders === true;

	const exempt = options.exempt === true;

	const targetOrigin = options.targetOrigin;

	const policy = targetOrigin === undefined ? undefined : createCsrfOriginPolicy(targetOrigin);

	const acceptsSource = createCsrfSourceCheck(options);

	const verify = async (request: Request): Promise<void> => {
		const submitted = await readSubmittedCsrfTokenFromBody(request);

		if (!verifyCsrfToken(request, submitted, capturedToken())) {
			throw new ForbiddenError('Invalid or missing CSRF token.', undefined, CSRF_MISMATCH_CODE);
		}

		if (!acceptsSource(request, request.headers.get('origin'))) {
			throw new ForbiddenError('Cross-site cookie requests are not allowed.');
		}
	};

	return (request: Request, caller: CsrfCaller): Promise<void> | undefined => {
		policy?.assertHost(request);

		// Only a method that writes needs its token verified.
		if (
			exempt ||
			bypassCredentials(caller, production, allowDevelopmentHeaders) ||
			!MUTATING_METHODS.has(request.method.toUpperCase())
		) {
			return;
		}

		return verify(request);
	};
}

export type { CsrfCaller, CsrfOptions };
export { createCsrfCheck, createCsrfResponsePolicy };
