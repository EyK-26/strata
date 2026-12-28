/** Risk-based combinations: each frontend, workspace mode and credential mode.
 * Not an exhaustive Cartesian matrix; failures remain individually visible. */
export const starterJourneyProfiles = [
	{
		name: 'api-token-none',
		frontend: 'api',
		auth: 'token',
		workspaces: false,
	},
	{
		name: 'api-token-rls',
		frontend: 'api',
		auth: 'token',
		workspaces: true,
	},
	{
		name: 'react-cookie-token-none',
		frontend: 'react',
		auth: 'cookie-token',
		workspaces: false,
	},
	{
		name: 'react-cookie-rls',
		frontend: 'react',
		auth: 'cookie',
		workspaces: true,
	},
	{
		name: 'react-cookie-none',
		frontend: 'react',
		auth: 'cookie',
		workspaces: false,
	},
	{
		name: 'react-cookie-token-rls',
		frontend: 'react',
		auth: 'cookie-token',
		workspaces: true,
	},
] as const;

export const starterResetRaceProfiles = starterJourneyProfiles.map(({ name }) => name);
