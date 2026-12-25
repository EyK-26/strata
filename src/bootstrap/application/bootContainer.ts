/** The values one boot publishes by token. Applications only read it, as a `ServiceResolver`. */

import {
	resolveTokenValue,
	type ServiceResolver,
	type ServiceToken,
	serviceTokenKey,
	serviceTokenName,
} from '@getstrata/core/contracts/token';

function createBootContainer() {
	const values = new Map<symbol, unknown>();

	return Object.freeze({
		set<T>(token: ServiceToken<T>, value: NoInfer<T>): void {
			values.set(serviceTokenKey(token), value);
		},
		has: (token: Parameters<ServiceResolver['has']>[0]) => values.has(serviceTokenKey(token)),
		resolve<T>(token: ServiceToken<T>): T {
			const key = serviceTokenKey(token);

			if (!values.has(key)) {
				throw new Error(`Service "${serviceTokenName(token)}" is not registered.`);
			}

			return resolveTokenValue(token, values.get(key));
		},
	});
}

type BootContainer = ReturnType<typeof createBootContainer>;

export type { BootContainer };
export { createBootContainer };
