import type { RouteRecord } from './registeredRoute';

/** Whether the route's `auth` alone asks for a signed-in user. */
function authRequiresSignIn(auth: RouteRecord['auth']): boolean {
	return auth === 'account' || auth === 'required' || auth === 'verified';
}

/** Whether only a signed-in user gets an answer from the route. */
function requiresSignIn(record: RouteRecord): boolean {
	return authRequiresSignIn(record.auth) || record.passwordConfirm;
}

/**
 * A route's rules as short labels, for `route:list`, `route:show` and `x-strata-middleware`.
 * `common: false` leaves out what an API document says of every route: the global stack, the
 * surface and the API limit.
 */
function routeLabels(record: RouteRecord | undefined, { common = true } = {}): string[] {
	if (!record) {
		return [];
	}

	const { auth, throttle, policy } = record;

	return [
		common && 'global',
		common && record.surface,
		record.csrf ? 'csrf' : 'csrf-exempt',
		record.tokens === 'identity' && 'token:identity',
		record.tokens === 'refuse' && 'token:denied',
		auth === 'guest' && 'guest',
		authRequiresSignIn(auth) && 'authenticated',
		auth === 'verified' && 'verified',
		record.signed && 'signed',
		record.passwordConfirm && 'password-confirm',
		record.admin && 'admin',
		record.ability !== undefined && `ability:${record.ability}`,
		record.tokenAbility !== undefined && `token-ability:${record.tokenAbility}`,
		policy && `policy:${policy.resource}.${policy.action}`,
		record.audience === 'scim' && 'scim',
		record.audience === 'identity' && 'identity',
		auth === 'account' && 'account',
		throttle !== undefined &&
			(common || throttle !== 'api') &&
			(throttle === 'register' ? throttle : `throttle:${throttle}`),
	].filter((label): label is string => typeof label === 'string');
}

export { requiresSignIn, routeLabels };
