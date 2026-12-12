import {
	absentAuth,
	type AuthOutcome,
	validatedAuthOutcome,
} from '@getstrata/core/auth/authOutcome';

/** Omitted schemes retain no-Authorization fallback; an empty list selects named use only. */
interface AuthGuard {
	/** HTTP Authorization tokens; '' selects requests without an Authorization header. */
	readonly schemes?: readonly string[];
	authenticate(request: Request): AuthOutcome | Promise<AuthOutcome>;
}

interface RegisteredAuthGuard {
	readonly guard: AuthGuard;
	readonly schemes: readonly string[];
}

type AuthenticationAttempt = Map<AuthGuard, Promise<AuthOutcome>>;

type CompositeDelegate = (
	request: Request,
	attempt?: AuthenticationAttempt,
) => Promise<AuthOutcome>;

const absenceSchemes = Object.freeze(['']);

const delegates = new WeakMap<
	AuthGuard,
	Readonly<{ authenticate: AuthGuard['authenticate']; resolve: CompositeDelegate }>
>();

function registerAuthGuard(guard: AuthGuard): RegisteredAuthGuard {
	if (typeof guard?.authenticate !== 'function') {
		throw new TypeError('Auth guards require authenticate().');
	}

	const supplied = guard.schemes;

	if (supplied === undefined) {
		return { guard, schemes: absenceSchemes };
	}

	const schemes = Array.isArray(supplied) ? [...supplied] : null;

	if (
		!schemes ||
		schemes.some(
			(scheme) =>
				typeof scheme !== 'string' ||
				(scheme !== '' && !/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/.test(scheme)),
		)
	) {
		throw new TypeError('Auth guard schemes must be HTTP scheme tokens or an empty string.');
	}

	return {
		guard,
		schemes: Object.freeze([...new Set(schemes.map((scheme) => scheme.toLowerCase()))]),
	};
}

/** Internal delegation shares one attempt without changing custom guard call signatures. */
function registerGuardDelegate(
	guard: AuthGuard,
	authenticate: AuthGuard['authenticate'],
	resolve: CompositeDelegate,
): void {
	delegates.set(guard, { authenticate, resolve });
}

function authenticateGuard(
	guard: AuthGuard,
	request: Request,
	attempt?: AuthenticationAttempt,
): Promise<AuthOutcome> {
	const cached = attempt?.get(guard);

	if (cached) {
		return cached;
	}

	const result = (async (): Promise<AuthOutcome> => {
		try {
			const delegate = delegates.get(guard);

			return validatedAuthOutcome(
				await (delegate && delegate.authenticate === guard.authenticate
					? delegate.resolve(request, attempt)
					: guard.authenticate(request)),
			);
		} catch (error) {
			return { status: 'error', user: null, credentialSource: null, error };
		}
	})();

	attempt?.set(guard, result);

	return result;
}

async function authenticateGuards(
	guards: readonly RegisteredAuthGuard[],
	request: Request,
	scheme: string,
	attempt?: AuthenticationAttempt,
): Promise<AuthOutcome> {
	if (request.headers.has('authorization') && !scheme) {
		return absentAuth;
	}

	let selectedAttempt = attempt;

	for (const { guard, schemes } of guards) {
		if (!schemes.includes(scheme)) {
			continue;
		}

		selectedAttempt ??= new Map();
		const outcome = await authenticateGuard(guard, request, selectedAttempt);

		if (outcome.status !== 'absent') {
			return outcome;
		}
	}

	return absentAuth;
}

export type { AuthGuard, CompositeDelegate, RegisteredAuthGuard };
export { authenticateGuard, authenticateGuards, registerAuthGuard, registerGuardDelegate };
