/** Risk-based combinations: each frontend, tenant mode and credential mode.
 * Not an exhaustive Cartesian matrix; failures remain individually visible. */
export const starterJourneyProfiles = [
	{
		name: 'api-token-none',
		frontend: 'api',
		auth: 'token',
		tenancy: 'none',
	},
	{
		name: 'api-token-rls',
		frontend: 'api',
		auth: 'token',
		tenancy: 'rls',
	},
	{
		name: 'react-cookie-token-none',
		frontend: 'react',
		auth: 'cookie-token',
		tenancy: 'none',
	},
	{
		name: 'react-cookie-rls',
		frontend: 'react',
		auth: 'cookie',
		tenancy: 'rls',
	},
	{
		name: 'react-cookie-none',
		frontend: 'react',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'react-cookie-token-rls',
		frontend: 'react',
		auth: 'cookie-token',
		tenancy: 'rls',
	},
] as const;

export const starterResetRaceProfiles = starterJourneyProfiles.map(({ name }) => name);
