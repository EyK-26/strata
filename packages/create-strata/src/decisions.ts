import type { Flags } from './flags.ts';

type Service = 'postgres' | 'redis' | 'mailpit';

/** What the generated files depend on, decided once from the flags before anything is written. */
function decide(flags: Flags) {
	const react = flags.frontend !== 'api';

	// In this order in the README.
	const extras = Object.freeze({
		scim: flags.scim === true,
		metrics: flags.metrics === true,
		github: flags.github === true,
		oidc: flags.oidc === true,
		saml: flags.saml === true,
		billing: flags.billing === true,
		webhooks: flags.webhooks === true,
		registration: flags.registration === true,
		passkeys: flags.passkeys === true,
	});

	for (const name of ['github', 'oidc', 'saml'] as const) {
		if (extras[name] && !react) {
			throw new Error(
				`--${name} signs browsers in on the React pages: leave out --frontend api or --${name}.`,
			);
		}
	}

	const redisCache = flags.cache === 'redis';

	const redisQueue = flags.queue === 'redis';

	const smtp = flags.mail === 'smtp';

	// PostgreSQL is the only database, so every application needs it.
	const services: Service[] = ['postgres'];

	if (redisCache || redisQueue) {
		services.push('redis');
	}

	if (smtp) {
		services.push('mailpit');
	}

	return Object.freeze({
		react,
		/** Browser sessions, which the React pages sign in with. */
		cookie: react,
		/** Bearer tokens: an API's only credential. */
		token: !react || flags['api-tokens'] === true,
		workspaces: flags.workspaces === true,
		redisCache,
		redisQueue,
		redis: redisCache || redisQueue,
		smtp,
		ci: flags.ci === 'github',
		extras,
		services: Object.freeze(services),
	});
}

type Decisions = ReturnType<typeof decide>;

/** `cookie`, `token` or `cookie-token`, as the README and AGENTS.md name the sign-in. */
function authLabel({ cookie, token }: Decisions): string {
	return [...(cookie ? ['cookie'] : []), ...(token ? ['token'] : [])].join('-');
}

/** The selected capabilities by their flag names. */
function selectedExtras({ cookie, token, extras }: Decisions): string[] {
	return [
		...Object.entries(extras)
			.filter(([, on]) => on)
			.map(([name]) => name),
		...(cookie && token ? ['api-tokens'] : []),
	];
}

export type { Decisions, Service };
export { authLabel, decide, selectedExtras };
