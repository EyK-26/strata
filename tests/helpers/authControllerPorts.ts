import type { BusinessRequestPorts } from '#bootstrap/persistenceContracts';
import { establishedAuthReader } from '#core/auth/authReader';

export const authControllerPorts: BusinessRequestPorts = {
	auth: establishedAuthReader,
	established: {
		auth: { user: null, credentialSource: null },
		workspace: { id: 1, slug: 'test' },
		memberships: [],
	},
	database: undefined as never,
	policy: undefined as never,
};
