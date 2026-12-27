/** Explicit replay authority is separate from pure environment metadata; never executed. */
import {
	createSamlServiceProvider,
	type SamlServiceProviderConfig,
	type SamlServiceProviderOptions,
} from '#core/auth/saml/samlServiceProvider';

export function samlReplayContracts(
	config: SamlServiceProviderConfig,
	requestCache: SamlServiceProviderOptions['requestCache'],
) {
	const options: SamlServiceProviderOptions = {
		...config,
		replayStore: { consume: async () => {} },
		requestCache,
	};

	createSamlServiceProvider(options);
	// @ts-expect-error A provider always requires explicit options and a replay owner.
	createSamlServiceProvider();
	// @ts-expect-error Pure metadata alone grants no replay authority.
	createSamlServiceProvider(config);
	// @ts-expect-error A malformed store has no consume operation.
	createSamlServiceProvider({ ...config, replayStore: {} });
}
