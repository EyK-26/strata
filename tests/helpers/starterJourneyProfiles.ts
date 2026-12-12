/** Risk-based combinations: each frontend, tenant mode and credential mode.
 * Not an exhaustive Cartesian matrix; failures remain individually visible. */
export const starterJourneyProfiles = [
	{
		name: 'api-cookie-none',
		frontend: 'api',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'react-cookie-column',
		frontend: 'react',
		auth: 'cookie',
		tenancy: 'column',
	},
	{
		name: 'api-cookie-rls',
		frontend: 'api',
		auth: 'cookie',
		tenancy: 'rls',
	},
	{
		name: 'react-combined-column',
		frontend: 'react',
		auth: 'cookie-token-jwt',
		tenancy: 'column',
	},
	{
		name: 'react-cookie-none',
		frontend: 'react',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'react-token-column',
		frontend: 'react',
		auth: 'token',
		tenancy: 'column',
	},
	{
		name: 'react-combined-rls',
		frontend: 'react',
		auth: 'cookie-token-jwt',
		tenancy: 'rls',
	},
	{
		name: 'api-jwt-none',
		frontend: 'api',
		auth: 'jwt',
		tenancy: 'none',
	},
	{
		name: 'react-cookie-token-column',
		frontend: 'react',
		auth: 'cookie-token',
		tenancy: 'column',
	},
] as const;

/** Additional same-proof contention journeys; the journey profiles above remain separate. */
export const starterResetRaceProfiles = [
	'api-cookie-none',
	'react-combined-column',
	'react-cookie-column',
	'react-cookie-none',
	'api-cookie-rls',
	'api-jwt-none',
	'react-token-column',
] as const satisfies readonly (typeof starterJourneyProfiles)[number]['name'][];
