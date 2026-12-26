import { type CorporateExtras, dockerLayerForNeeded, type StarterLayers } from './types.ts';

const noneExtras: CorporateExtras = {
	scim: false,
	metrics: false,
	oauthGithub: false,
	oidc: false,
	saml: false,
	billing: false,
	webhooks: false,
};

function withDocker(
	layers: Omit<StarterLayers, 'docker'>,
	composeForNeededTools: boolean,
): StarterLayers {
	return {
		...layers,
		docker: dockerLayerForNeeded(layers, composeForNeededTools),
	};
}

function defaultLayers(): StarterLayers {
	return withDocker(
		{
			frontend: 'react',
			auth: 'cookie',
			tenancy: 'none',
			cache: 'array',
			queue: 'sync',
			mail: 'log',
			extras: { ...noneExtras },
		},
		false,
	);
}

export { defaultLayers };
