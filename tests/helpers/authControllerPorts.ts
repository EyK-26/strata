import type { BusinessRequestPorts } from '@getstrata/bootstrap/persistenceContracts';
import { establishedAuthReader } from '@getstrata/core/auth/authReader';

export const authControllerPorts: BusinessRequestPorts = {
	auth: establishedAuthReader,
	established: {
		auth: { user: null, credentialSource: null },
		tenant: { id: 1, slug: 'test' },
		memberships: [],
	},
	database: undefined as never,
	policy: undefined as never,
};
