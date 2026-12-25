import { composeDefinition } from '../../src/bootstrap/application/compose';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import type { ServiceToken } from '../../src/core/contracts/token';
import type { User } from '../helpers/definedUser';

declare const users: typeof User & never;

declare const application: Omit<Parameters<typeof composeDefinition>[0], 'auth'>;

type ServicesOf<T> = T extends ServiceToken<infer S> ? S : never;

const app = composeDefinition({
	...application,
	frontend: 'react',
	tenancy: 'none',
	database: () => ({ url: '' }),
	auth: defineAuth({ model: users, oidc: true }),
});

declare const services: ServicesOf<typeof app.accountServices>;

// Selected capabilities are present without narrowing, the rest absent.
services.session.bind(undefined);
services.oidc.bind(undefined);
// @ts-expect-error SCIM is not selected.
services.scim.bind(undefined);
