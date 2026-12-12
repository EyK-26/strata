/** Risk-based combinations: each engine, frontend, tenant mode and credential mode.
 * Not an exhaustive Cartesian matrix; failures remain individually visible. */
export const starterJourneyProfiles = [
	{
		name: 'postgres-api-cookie-none',
		database: 'postgres',
		frontend: 'api',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'sqlite-spa-cookie-column',
		database: 'sqlite',
		frontend: 'spa-react',
		auth: 'cookie',
		tenancy: 'column',
	},
	{
		name: 'postgres-api-cookie-rls',
		database: 'postgres',
		frontend: 'api',
		auth: 'cookie',
		tenancy: 'rls',
	},
	{
		name: 'postgres-hybrid-combined-column',
		database: 'postgres',
		frontend: 'hybrid',
		auth: 'cookie-token-jwt',
		tenancy: 'column',
	},
	{
		name: 'sqlite-htmx-cookie-none',
		database: 'sqlite',
		frontend: 'server-htmx',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'sqlite-spa-token-column',
		database: 'sqlite',
		frontend: 'spa-react',
		auth: 'token',
		tenancy: 'column',
	},
	{
		name: 'postgres-hybrid-combined-rls',
		database: 'postgres',
		frontend: 'hybrid',
		auth: 'cookie-token-jwt',
		tenancy: 'rls',
	},
	{
		name: 'postgres-api-jwt-none',
		database: 'postgres',
		frontend: 'api',
		auth: 'jwt',
		tenancy: 'none',
	},
	{
		name: 'sqlite-hybrid-cookie-token-column',
		database: 'sqlite',
		frontend: 'hybrid',
		auth: 'cookie-token',
		tenancy: 'column',
	},
	{
		name: 'sqlite-api-jwt-none',
		database: 'sqlite',
		frontend: 'api',
		auth: 'jwt',
		tenancy: 'none',
	},
	{
		name: 'postgres-htmx-cookie-none',
		database: 'postgres',
		frontend: 'server-htmx',
		auth: 'cookie',
		tenancy: 'none',
	},
	{
		name: 'postgres-spa-token-column',
		database: 'postgres',
		frontend: 'spa-react',
		auth: 'token',
		tenancy: 'column',
	},
] as const;

/** Additional same-proof contention journeys; the journey profiles above remain separate. */
export const starterResetRaceProfiles = [
	'postgres-api-cookie-none',
	'postgres-hybrid-combined-column',
	'sqlite-spa-cookie-column',
	'sqlite-htmx-cookie-none',
	'postgres-api-cookie-rls',
	'postgres-api-jwt-none',
	'postgres-spa-token-column',
] as const satisfies readonly (typeof starterJourneyProfiles)[number]['name'][];
