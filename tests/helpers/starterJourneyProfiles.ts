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
		name: 'spa-cookie-column',
		frontend: 'spa-react',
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
		name: 'hybrid-combined-column',
		frontend: 'hybrid',
		auth: 'cookie-token-jwt',
		tenancy: 'column',
	},
	{
		name: 'htmx-cookie-none',
		frontend: 'server-htmx',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'spa-token-column',
		frontend: 'spa-react',
		auth: 'token',
		tenancy: 'column',
	},
	{
		name: 'hybrid-combined-rls',
		frontend: 'hybrid',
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
		name: 'hybrid-cookie-token-column',
		frontend: 'hybrid',
		auth: 'cookie-token',
		tenancy: 'column',
	},
] as const;

/** Additional same-proof contention journeys; the journey profiles above remain separate. */
export const starterResetRaceProfiles = [
	'api-cookie-none',
	'hybrid-combined-column',
	'spa-cookie-column',
	'htmx-cookie-none',
	'api-cookie-rls',
	'api-jwt-none',
	'spa-token-column',
] as const satisfies readonly (typeof starterJourneyProfiles)[number]['name'][];
