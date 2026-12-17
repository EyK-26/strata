import {
	AUTH_STACKS,
	authNeedsUsers,
	authUsesCookie,
	authUsesJwt,
	authUsesToken,
	CACHE_DRIVERS,
	type CorporateExtras,
	DOCKER_SERVICE_NAMES,
	type DockerServiceName,
	extraApplies,
	FRONTENDS,
	MAIL_DRIVERS,
	neededDockerServices,
	QUEUE_DRIVERS,
	selectedDockerServices,
	type StarterLayers,
	TENANCY_DRIVERS,
	usesTenantTable,
} from './types.ts';

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };

export interface FeatureRequirement {
	readonly feature:
		keyof CorporateExtras | 'passkeys' | 'tenancy:rls' | 'reference:work-tracker' | 'auth:accounts';
	readonly capability:
		| 'database:postgres'
		| 'auth:cookie'
		| 'auth:users'
		| 'auth:mfa'
		| 'auth:email-verification'
		| 'tenancy:enabled'
		| 'config:signed-urls'
		| 'frontend:react';
}

/** Known starter capabilities, compiled once before generation acquires an output directory. */
export interface StarterFeaturePlan {
	readonly version: 1;
	readonly reference?: 'work-tracker';
	readonly layers: Immutable<StarterLayers>;
	readonly requirements: readonly FeatureRequirement[];
	readonly conflicts: readonly string[];
	readonly decisions: Readonly<{
		rls: boolean;
		schemaTenants: boolean;
		initialAdmin: boolean;
		mfa: boolean;
		emailVerification: boolean;
		scim: boolean;
		github: boolean;
		oidc: boolean;
		saml: boolean;
		bearerApi: boolean;
		jsonCookieAccounts: boolean;
		jsonAccounts: boolean;
		serverViews: boolean;
		apiDocs: boolean;
		redisQueue: boolean;
		redis: boolean;
		composeUpCommand: string;
		workTracker: boolean;
		authMechanisms: readonly string[];
		sessionSecret: boolean;
		tenantUsers: boolean;
		cookieVerification: boolean;
		jsonVerification: boolean;
		tokenLoginPath: '/api/v1/auth/login' | '/api/v1/auth/tokens';
		htmlCookieAccounts: boolean;
		signedUrls: boolean;
		dedicatedSigningSecret: boolean;
		users: boolean;
		cookie: boolean;
		token: boolean;
		jwt: boolean;
		htmlAuth: boolean;
		tenantTable: boolean;
		pendingMfa: boolean;
		browserTransport: 'cookie' | 'token' | 'jwt' | 'headers';
	}>;
	readonly services: Readonly<{
		required: readonly DockerServiceName[];
		docker: readonly DockerServiceName[];
		local: readonly DockerServiceName[];
	}>;
	/** Required feature-controlled outputs; template assets are inventoried after rendering. */
	readonly artifacts: readonly string[];
}

const EXTRA_KEYS: readonly (keyof CorporateExtras)[] = [
	'mfa',
	'emailVerification',
	'scim',
	'metrics',
	'oauthGithub',
	'oidc',
	'saml',
	'billing',
	'webhooks',
];

export function compileStarterFeatures(
	input: StarterLayers,
	reference?: 'work-tracker',
): StarterFeaturePlan {
	if (reference !== undefined && reference !== 'work-tracker') {
		throw new Error('Unknown reference domain.');
	}

	if (!input || typeof input !== 'object') {
		throw new Error('Starter layers are required.');
	}

	// Layer manifests record `database: "postgres"`; any other stored choice is refused, not ignored.
	if (
		Object.hasOwn(input, 'database') &&
		(input as { database?: unknown }).database !== 'postgres'
	) {
		throw new Error('Invalid starter database: PostgreSQL is the only database Strata supports.');
	}

	const choices = {
		frontend: FRONTENDS,
		auth: AUTH_STACKS,
		tenancy: TENANCY_DRIVERS,
		cache: CACHE_DRIVERS,
		queue: QUEUE_DRIVERS,
		mail: MAIL_DRIVERS,
	};

	for (const [key, values] of Object.entries(choices)) {
		if (!(values as readonly unknown[]).includes(input[key as keyof typeof choices])) {
			throw new Error(`Invalid starter ${key}.`);
		}
	}

	if (!input.extras || !input.docker?.services) {
		throw new Error('Starter extras and Docker service selections are required.');
	}

	for (const key of EXTRA_KEYS) {
		if (
			typeof input.extras[key] !== 'boolean' &&
			!(key === 'saml' && input.extras[key] === undefined)
		) {
			throw new Error(`Invalid starter extra ${key}.`);
		}
	}

	if (typeof input.docker.enabled !== 'boolean') {
		throw new Error('Invalid Docker enabled flag.');
	}

	for (const key of DOCKER_SERVICE_NAMES) {
		if (typeof input.docker.services[key] !== 'boolean') {
			throw new Error(`Invalid Docker service ${key}.`);
		}
	}

	const conflicts: string[] = [];

	const requirements: FeatureRequirement[] = [];

	if (input.tenancy === 'rls') {
		requirements.push({ feature: 'tenancy:rls', capability: 'database:postgres' });
	}

	for (const key of EXTRA_KEYS) {
		if (!input.extras[key]) {
			continue;
		}

		if (!['metrics', 'billing', 'webhooks'].includes(key)) {
			requirements.push({
				feature: key,
				capability: ['oauthGithub', 'oidc', 'saml'].includes(key) ? 'auth:cookie' : 'auth:users',
			});
		}

		if (key === 'oauthGithub' || key === 'oidc' || key === 'saml') {
			requirements.push({ feature: key, capability: 'frontend:react' });
		}

		if (!extraApplies(key, input.auth, input.frontend)) {
			conflicts.push(
				key === 'oauthGithub' || key === 'oidc' || key === 'saml'
					? `${key} requires React with cookie authentication.`
					: `${key} is unsupported with ${input.auth} authentication.`,
			);
		}
	}

	if (reference === 'work-tracker') {
		requirements.push(
			{ feature: 'reference:work-tracker', capability: 'auth:users' },
			{ feature: 'reference:work-tracker', capability: 'tenancy:enabled' },
		);

		if (!authNeedsUsers(input.auth) || !usesTenantTable(input.tenancy)) {
			conflicts.push('Work tracker requires user authentication and tenant isolation.');
		}
	}

	if (input.passkeys !== undefined && typeof input.passkeys !== 'boolean') {
		throw new Error('Invalid passkeys setting.');
	}

	if (input.passkeys) {
		requirements.push(
			{ feature: 'passkeys', capability: 'auth:mfa' },
			{ feature: 'passkeys', capability: 'auth:email-verification' },
		);

		if (
			!input.extras.mfa ||
			!input.extras.emailVerification ||
			!['cookie', 'cookie-token', 'token'].includes(input.auth)
		) {
			conflicts.push(
				'Passkeys require a password starter with MFA and email verification available.',
			);
		}
	}

	if (conflicts.length) {
		throw new Error(`Invalid starter feature plan: ${conflicts.join(' ')}`);
	}

	if (input.registration !== undefined && typeof input.registration !== 'boolean') {
		throw new Error('Invalid public registration setting.');
	}

	const layers = Object.freeze({
		...(input.passkeys ? { passkeys: true } : {}),
		...(input.registration === true ? { registration: true } : {}),
		frontend: input.frontend,
		auth: input.auth,
		tenancy: input.tenancy,
		cache: input.cache,
		queue: input.queue,
		mail: input.mail,
		extras: Object.freeze(
			Object.fromEntries(
				EXTRA_KEYS.map((key) => [key, input.extras[key] ?? false]),
			) as unknown as CorporateExtras,
		),
		docker: Object.freeze({
			enabled: input.docker.enabled,
			services: Object.freeze(
				Object.fromEntries(
					DOCKER_SERVICE_NAMES.map((key) => [key, input.docker.services[key]]),
				) as StarterLayers['docker']['services'],
			),
		}),
	});

	const users = authNeedsUsers(layers.auth);

	const cookie = authUsesCookie(layers.auth);

	const token = authUsesToken(layers.auth);

	const jwt = authUsesJwt(layers.auth);

	const tenantTable = usesTenantTable(layers.tenancy);

	const serverViews = layers.frontend === 'react';

	const bearerApi = token || jwt;

	const jsonCookieAccounts = cookie;

	if (users) {
		requirements.push({ feature: 'auth:accounts', capability: 'config:signed-urls' });
	}

	const required = neededDockerServices(layers);

	const docker = selectedDockerServices(layers);

	const decisions = Object.freeze({
		workTracker: reference === 'work-tracker',
		authMechanisms: Object.freeze([
			...(token ? ['api'] : []),
			...(jwt ? ['jwt'] : []),
			...(cookie ? ['session'] : []),
		]),
		// React flash messages are signed even when authentication uses no session.
		sessionSecret: cookie || serverViews,
		tenantUsers: tenantTable && users,
		cookieVerification: cookie && layers.extras.emailVerification,
		jsonVerification: (bearerApi || jsonCookieAccounts) && layers.extras.emailVerification,
		tokenLoginPath: cookie ? ('/api/v1/auth/tokens' as const) : ('/api/v1/auth/login' as const),
		htmlCookieAccounts: cookie && serverViews,
		signedUrls: users,
		dedicatedSigningSecret: users && !cookie,
		rls: layers.tenancy === 'rls',
		schemaTenants: tenantTable || layers.extras.scim,
		initialAdmin: users && layers.extras.mfa && layers.extras.emailVerification,
		mfa: layers.extras.mfa && users,
		emailVerification: layers.extras.emailVerification && users,
		scim: layers.extras.scim && users,
		github: layers.extras.oauthGithub && cookie && serverViews,
		oidc: layers.extras.oidc && cookie && serverViews,
		saml: Boolean(layers.extras.saml && cookie && serverViews),
		bearerApi,
		jsonCookieAccounts,
		jsonAccounts: bearerApi || jsonCookieAccounts,
		serverViews,
		apiDocs: layers.frontend === 'api',
		redisQueue: layers.queue === 'redis',
		redis: layers.cache === 'redis' || layers.queue === 'redis',
		composeUpCommand: docker.includes('adminer')
			? 'docker compose --profile debug up -d --wait --wait-timeout 180'
			: 'docker compose up -d --wait --wait-timeout 180',
		users,
		cookie,
		token,
		jwt,
		htmlAuth: cookie && serverViews,
		tenantTable,
		pendingMfa: layers.extras.mfa && cookie,
		browserTransport: cookie ? ('cookie' as const) : (layers.auth as 'token' | 'jwt' | 'headers'),
	});

	const artifacts = [
		'AGENTS.md',
		'package.json',
		'src/bootstrap/createApp.ts',
		'src/config/auth.ts',
		'src/routes/api.ts',
		'src/routes/web.ts',
		'src/models/register.ts',
		'src/policies/register.ts',
		'src/db/migrations/0001_starter_schema.ts',
		'src/db/migrations/0009_failed_job_storage.ts',
		'src/db/migrations/0010_widen_audit_identifiers.ts',
		'src/db/migrations/0011_index_outbox_retention.ts',
	];

	if (decisions.users) {
		artifacts.push(
			'src/http/controllers/AuthController.ts',
			'src/http/auth/account.ts',
			'src/models/User.ts',
			'src/db/factories/UserFactory.ts',
			'src/models/AuthOneTimeToken.ts',
			'src/db/migrations/0006_account_state.ts',
			'src/db/migrations/0008_auth_credential_indexes.ts',
			'src/db/migrations/0012_upgrade_credential_integrity.ts',
			'src/db/migrations/0013_user_email_lookup.ts',
			'src/db/migrations/0014_encryption_rotation.ts',
			'src/cli/encryptionRotation.ts',
		);
	}

	if (decisions.htmlAuth) {
		artifacts.push('src/http/controllers/AuthWebController.ts');
	}

	if (decisions.serverViews) {
		artifacts.push(
			'src/http/controllers/HomeController.ts',
			'resources/js/Pages/Home.tsx',
			'resources/js/Layouts/App.tsx',
			'resources/js/render.tsx',
			'public/assets/site.css',
		);
	}

	if (decisions.token) {
		artifacts.push('src/models/ApiToken.ts');
	}

	if (decisions.htmlAuth) {
		artifacts.push(
			'resources/js/Pages/Auth/Login.tsx',
			'resources/js/Pages/Auth/Register.tsx',
			'resources/js/Pages/Auth/ForgotPassword.tsx',
			'resources/js/Pages/Auth/ResetPassword.tsx',
		);
	}

	if (decisions.pendingMfa) {
		artifacts.push('src/bootstrap/pendingMfa.ts');
	}

	if (decisions.pendingMfa && decisions.htmlAuth) {
		artifacts.push(
			'resources/js/Pages/Auth/MfaChallenge.tsx',
			'resources/js/Pages/Auth/MfaSetup.tsx',
			'resources/js/Pages/Auth/ConfirmPassword.tsx',
		);
	}

	if (decisions.htmlAuth && layers.extras.emailVerification) {
		artifacts.push('resources/js/Pages/Auth/VerifyEmail.tsx');
	}

	if (layers.extras.scim) {
		artifacts.push('src/http/controllers/ScimController.ts');
	}

	if (layers.extras.billing) {
		artifacts.push(
			'src/billing/applyStripeWebhook.ts',
			'src/http/controllers/BillingController.ts',
		);
	}

	if (layers.extras.webhooks) {
		artifacts.push('src/jobs/dispatchOutboundWebhookJob.ts', 'src/webhooks/dispatchWebhook.ts');
	}

	if (decisions.workTracker) {
		artifacts.push(
			'docs/WORK_TRACKER.md',
			'src/domain/workTracker.ts',
			'src/models/workTracker.ts',
			'src/http/controllers/WorkTrackerController.ts',
			'src/http/requests/WorkRequest.ts',
			'src/db/migrations/0007_work_tracker.ts',
		);
	}

	return Object.freeze({
		version: 1,
		...(reference ? { reference } : {}),
		layers,
		decisions,
		requirements: Object.freeze(requirements.map((rule) => Object.freeze(rule))),
		conflicts: Object.freeze(conflicts),
		services: Object.freeze({
			required: Object.freeze(required),
			docker: Object.freeze(docker),
			local: Object.freeze(required.filter((service) => !docker.includes(service))),
		}),
		artifacts: Object.freeze(artifacts.sort()),
	});
}

/** Credential tables installed by this starter's authentication schema. */
export function starterCredentialTables(plan: StarterFeaturePlan): string[] {
	const { users, cookie, token } = plan.decisions;

	return [
		...(users ? ['auth_one_time_tokens'] : []),
		...(cookie ? ['sessions'] : []),
		...(token ? ['api_tokens'] : []),
	];
}
