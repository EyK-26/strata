import { createServiceToken } from '@getstrata/core/contracts/token';

import type { AppDefinition, ApplicationAuthServices } from './compose';

const metadata: ApplicationAuthServices['metadata'] = Object.freeze(
	Object.assign(
		() => ({
			authenticate: async () =>
				Object.freeze({ status: 'absent' as const, user: null, credentialSource: null }),
			workspaceAbilities: () => [],
			memberships: async () => Object.freeze([]),
			tenant: async () => null,
		}),
		// Nothing to read: a request without credential headers opens no persistence for it.
		{ standardCredentials: true as const },
	),
);

/** The auth of an application without `auth`: nobody signs in, so every visitor is anonymous. */
const NO_AUTH: AppDefinition<ApplicationAuthServices>['auth'] = Object.freeze({
	token: createServiceToken<ApplicationAuthServices>('application.no-auth'),
	session: false,
	create: ({ environment, production }) => ({
		metadata,
		config: {
			signatureSecret: environment.SIGNED_URL_SECRET?.trim() ?? '',
			sessionEnabled: false,
			tokenEnabled: false,
			jwtEnabled: false,
			basicEnabled: false,
			sessionCookie: { cookieName: 'strata_session', production: production === true },
			// Read only for password-confirm routes, which boot refuses here.
			passwordConfirmation: { secret: '', cookieName: 'password_confirm', ttlSeconds: 0 },
		},
	}),
});

export { NO_AUTH };
