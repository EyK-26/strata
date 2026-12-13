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
		name: 'api-cookie-none',
		frontend: 'api',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'react-cookie-rls',
		frontend: 'react',
		auth: 'cookie',
		tenancy: 'rls',
	},
	{
		name: 'api-cookie-rls',
		frontend: 'api',
		auth: 'cookie',
		tenancy: 'rls',
	},
	{
		name: 'react-combined-none',
		frontend: 'react',
		auth: 'cookie-token-jwt',
		tenancy: 'none',
	},
	{
		name: 'react-cookie-none',
		frontend: 'react',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'react-token-rls',
		frontend: 'react',
		auth: 'token',
		tenancy: 'rls',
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
		name: 'react-cookie-token-rls',
		frontend: 'react',
		auth: 'cookie-token',
		tenancy: 'rls',
	},
] as const;

/** Additional same-proof contention journeys; the journey profiles above remain separate. */
export const starterResetRaceProfiles = [
	'api-cookie-none',
	'react-combined-none',
	'react-combined-rls',
	'react-cookie-rls',
	'react-cookie-none',
	'api-cookie-rls',
	'api-jwt-none',
	'react-token-rls',
] as const satisfies readonly (typeof starterJourneyProfiles)[number]['name'][];
