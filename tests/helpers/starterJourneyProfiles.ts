/** Risk-based combinations: each frontend, tenant mode and credential mode.
 * Not an exhaustive Cartesian matrix; failures remain individually visible. */
const profiles = [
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

// Internal renderer combinations exercise guard regressions only. Every release
// journey must map to a public frontend and its supported credential selection.
export const starterJourneyProfiles = profiles.filter(({ frontend, auth }) =>
	frontend === 'api' ? auth === 'token' : auth === 'cookie' || auth === 'cookie-token',
);

export const guardRegressionProfiles = profiles.filter(
	(profile) => !starterJourneyProfiles.includes(profile),
);

export const starterResetRaceProfiles = starterJourneyProfiles.map(({ name }) => name);
