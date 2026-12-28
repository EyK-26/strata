/** Records for tests that hand a route to a reader without composing it in a kernel. */
import type { RouteRecord, RouteRequestPolicy } from '#core/openapi/registeredRoute';

import { checkedRouteRequestPolicy } from '../../src/bootstrap/requestPolicy';
import { writeRouteRecord } from '../../src/bootstrap/routeRecord';

/** An anonymous API route with no rules, but for what `rules` says. */
export function record(rules: Partial<RouteRecord> = {}): RouteRecord {
	return {
		surface: 'api',
		audience: 'visitor',
		auth: 'none',
		csrf: false,
		tokens: 'ignore',
		passwordConfirm: false,
		admin: false,
		signed: false,
		...rules,
	};
}

/**
 * What a record asks of a caller, by its own field names: a flag that is off and a rule that is
 * absent are left out.
 */
export function rulesOf(route: RouteRecord | undefined): string[] {
	if (!route) {
		return [];
	}

	const { surface, audience, auth, csrf, tokens, passwordConfirm, admin, throttle } = route;

	const { ability, tokenAbility, policy, signed } = route;

	return Object.entries({
		surface,
		audience,
		auth: auth !== 'none' && auth,
		csrf,
		tokens,
		signed: signed !== false,
		passwordConfirm,
		admin,
		ability,
		tokenAbility,
		policy: policy && `${policy.resource}.${policy.action}`,
		throttle,
	}).flatMap(([field, value]) =>
		value === undefined || value === false ? [] : [value === true ? field : `${field}=${value}`],
	);
}

export function withRequestPolicy<Handler extends (...args: never) => unknown>(
	handler: Handler,
	policy: RouteRequestPolicy,
): Handler {
	writeRouteRecord(handler, record({ request: checkedRouteRequestPolicy(policy) }));

	return handler;
}

/** A route that asks for a member and takes any credential, to drive persistence alone. */
export const memberRoute = record({ audience: 'member', tokens: 'admit' });
