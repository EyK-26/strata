import { defaultLayers } from './presets.ts';
import {
	CACHE_DRIVERS,
	type CacheLayer,
	DOCKER_SERVICE_NAMES,
	dockerLayerForNeeded,
	type DockerServiceName,
	enableDockerServices,
	extraApplies,
	type FrontendMode,
	FRONTENDS,
	MAIL_DRIVERS,
	type MailLayer,
	neededDockerServices,
	QUEUE_DRIVERS,
	type QueueLayer,
	reconcileDocker,
	type StarterLayers,
	TENANCY_DRIVERS,
	type TenancyLayer,
} from './types.ts';

interface ParsedFlags {
	help: boolean;
	version?: boolean;
	yes: boolean;
	noInteractive: boolean;
	projectName?: string;
	frontend?: FrontendMode;
	apiTokens?: boolean;
	passkeys?: boolean;
	ci?: 'github';
	registration?: boolean;
	tenancy?: TenancyLayer;
	cache?: CacheLayer;
	queue?: QueueLayer;
	mail?: MailLayer;
	extras: Partial<StarterLayers['extras']>;
	docker?: boolean;
	dockerServices?: DockerServiceName[];
}

function usage(): string {
	return `Usage: create-strata [project-name | path] [options]

Scaffold a PostgreSQL app. React uses browser sessions. API-only apps use
opaque bearer tokens. Pass --yes to accept defaults without the wizard.
The target must be new or an empty directory (\`.\` scaffolds into the current one).

Inside a generated project:
  bunx create-strata upgrade:plan   Print a command for a matching reference starter
  bunx create-strata upgrade:diff   Compare starter files without modifying the app
  bunx create-strata upgrade:adopt --apply   Record a reviewed installer baseline
  bunx create-strata install:passkeys    Add optional passkeys
  bunx create-strata install:api     Add external API tokens
  bunx create-strata install:oidc    Add OpenID Connect to React
  bunx create-strata install:saml    Add SAML to React
  bunx create-strata install:scim    Add account provisioning

Options:
  --frontend          react | api
  --api-tokens        Add tokens for external clients to a React app
  --tenancy           none | rls (rls is PostgreSQL row-level security)
  --cache             array | redis
  --queue             sync | redis
  --mail              log | smtp
  --passkeys          Offer WebAuthn alongside password login
  --registration / --no-registration
                      Allow public signup (off by default)
  Email verification and MFA enrollment are always available. Admins require both.
  --scim / --no-scim
  --metrics / --no-metrics
  --oauth-github / --no-oauth-github
  --oidc / --no-oidc
  --saml / --no-saml
  --billing / --no-billing
  --webhooks / --no-webhooks
  --ci github         Add a GitHub Actions workflow: typecheck, format, test database, bun test
  --docker            Write Docker Compose for every selected tool that needs a service
  --no-docker         Skip docker-compose.yml; use installs already on this machine
  --docker-services   Subset: postgres, redis, mailpit, adminer (comma-separated)
  --yes, -y, --no-interactive
                      Accept the defaults and the flags given, without the wizard
  -h, --help
  --version

Examples:
  bunx create-strata my-app
  bunx create-strata my-app --yes
  bunx create-strata html --frontend react --api-tokens --cache redis --queue redis --docker --yes
  bunx create-strata service --frontend api --no-docker --yes
`;
}

function takeValue(arg: string, prefix: string): string | undefined {
	if (arg.startsWith(`${prefix}=`)) {
		return arg.slice(prefix.length + 1);
	}

	return undefined;
}

function requireValue(value: string | undefined, flag: string): string {
	if (!value || value.startsWith('-')) {
		throw new Error(`Missing value for ${flag}.`);
	}

	return value;
}

function parseEnum<T extends string>(value: string, allowed: readonly T[], label: string): T {
	if ((allowed as readonly string[]).includes(value)) {
		return value as T;
	}

	throw new Error(`Unknown ${label} "${value}". Expected ${allowed.join(', ')}.`);
}

function parseDockerServiceList(raw: string): DockerServiceName[] {
	const names = raw
		.split(',')
		.map((part) => part.trim().toLowerCase())
		.filter((part) => part.length > 0);

	const unknown = names.filter(
		(name) => !(DOCKER_SERVICE_NAMES as readonly string[]).includes(name),
	);

	if (unknown.length > 0) {
		throw new Error(
			`Unknown docker service "${unknown.join(', ')}". Expected ${DOCKER_SERVICE_NAMES.join(', ')}.`,
		);
	}

	return names as DockerServiceName[];
}

function dockerFlagsProvided(flags: ParsedFlags): boolean {
	return flags.docker !== undefined || flags.dockerServices !== undefined;
}

function parseCreateStrataArgs(argv: string[]): ParsedFlags {
	const flags: ParsedFlags = {
		help: false,
		yes: false,
		noInteractive: false,
		extras: {},
	};

	const positional: string[] = [];

	const seen = new Map<string, string>();

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];

		if (!arg) {
			continue;
		}

		if (arg.startsWith('-')) {
			const flag = arg.split('=', 1)[0] ?? arg;

			const key = flag === '--no-interactive' ? flag : flag.replace(/^--no-/, '--');

			const previous = seen.get(key);

			if (previous) {
				throw new Error(
					previous === flag
						? `Specify ${flag} only once.`
						: `Conflicting options ${previous} and ${flag}.`,
				);
			}

			seen.set(key, flag);
		}

		if (arg === '--apply') {
			throw new Error('Use --apply only with upgrade:adopt, after reviewing upgrade:diff.');
		}

		if (arg === '--version') {
			flags.version = true;
			continue;
		}

		if (arg === '-h' || arg === '--help') {
			flags.help = true;
			continue;
		}

		if (arg === '--passkeys') {
			flags.passkeys = true;
			continue;
		}

		if (arg === '--registration' || arg === '--no-registration') {
			flags.registration = arg === '--registration';
			continue;
		}

		if (arg === '--api-tokens') {
			flags.apiTokens = true;
			continue;
		}

		if (arg === '--yes' || arg === '-y') {
			flags.yes = true;
			continue;
		}

		if (arg === '--no-interactive') {
			flags.noInteractive = true;
			continue;
		}

		if (arg === '--docker' || arg === '--no-docker') {
			flags.docker = arg === '--docker';
			continue;
		}

		const dockerServicesInline = takeValue(arg, '--docker-services');

		if (dockerServicesInline !== undefined) {
			flags.dockerServices = parseDockerServiceList(
				requireValue(dockerServicesInline, '--docker-services'),
			);
			continue;
		}

		if (arg === '--docker-services') {
			flags.dockerServices = parseDockerServiceList(
				requireValue(argv[index + 1], '--docker-services'),
			);
			index += 1;
			continue;
		}

		const boolFlags: Array<[string, keyof StarterLayers['extras'], boolean]> = [
			['--mfa', 'mfa', true],
			['--email-verification', 'emailVerification', true],
			['--scim', 'scim', true],
			['--no-scim', 'scim', false],
			['--metrics', 'metrics', true],
			['--no-metrics', 'metrics', false],
			['--oauth-github', 'oauthGithub', true],
			['--no-oauth-github', 'oauthGithub', false],
			['--oidc', 'oidc', true],
			['--saml', 'saml', true],
			['--no-saml', 'saml', false],
			['--no-oidc', 'oidc', false],
			['--billing', 'billing', true],
			['--no-billing', 'billing', false],
			['--webhooks', 'webhooks', true],
			['--no-webhooks', 'webhooks', false],
		];

		const boolMatch = boolFlags.find(([name]) => name === arg);

		if (boolMatch) {
			flags.extras[boolMatch[1]] = boolMatch[2];
			continue;
		}

		const pairs: Array<[string, (value: string) => void]> = [
			[
				'--frontend',
				(value) => {
					flags.frontend = parseEnum(value, FRONTENDS, 'frontend');
				},
			],
			[
				'--tenancy',
				(value) => {
					flags.tenancy = parseEnum(value, TENANCY_DRIVERS, 'tenancy');
				},
			],
			[
				'--cache',
				(value) => {
					flags.cache = parseEnum(value, CACHE_DRIVERS, 'cache');
				},
			],
			[
				'--queue',
				(value) => {
					flags.queue = parseEnum(value, QUEUE_DRIVERS, 'queue');
				},
			],
			[
				'--mail',
				(value) => {
					flags.mail = parseEnum(value, MAIL_DRIVERS, 'mail');
				},
			],
			[
				'--ci',
				(value) => {
					flags.ci = parseEnum(value, ['github'] as const, 'ci');
				},
			],
		];

		let matched = false;

		for (const [name, apply] of pairs) {
			const inline = takeValue(arg, name);

			if (inline !== undefined) {
				apply(requireValue(inline, name));
				matched = true;
				break;
			}

			if (arg === name) {
				apply(requireValue(argv[index + 1], name));
				index += 1;
				matched = true;
				break;
			}
		}

		if (matched) {
			continue;
		}

		if (arg.startsWith('-')) {
			throw new Error(`Unknown option ${arg}. Pass --help to list flags.`);
		}

		positional.push(arg);
	}

	if (positional.length > 1) {
		throw new Error(
			`Unexpected argument "${positional[1]}". Pass one project name or path; options start with --.`,
		);
	}

	if (flags.docker === false && flags.dockerServices) {
		throw new Error('Conflicting options --no-docker and --docker-services.');
	}

	if (flags.version && argv.length > 1) {
		throw new Error('Run --version on its own.');
	}

	if (positional[0]) {
		flags.projectName = positional[0];
	}

	return flags;
}

function applyDockerFlags(layers: StarterLayers, flags: ParsedFlags): StarterLayers {
	const needed = neededDockerServices(layers);

	if (flags.docker === false) {
		return {
			...layers,
			docker: dockerLayerForNeeded(layers, false),
		};
	}

	if (flags.dockerServices) {
		const selected = flags.dockerServices;

		if (selected.length === 0) {
			throw new Error('--docker-services requires at least one service.');
		}

		for (const name of selected) {
			if (name === 'adminer') {
				if (!selected.includes('postgres')) {
					throw new Error('--docker-services adminer requires postgres in the same list.');
				}
			} else if (!needed.includes(name)) {
				throw new Error(
					`--docker-services ${name} requires a selected feature that uses it (cache=${layers.cache}, queue=${layers.queue}, mail=${layers.mail}).`,
				);
			}
		}

		return {
			...layers,
			docker: {
				enabled: selected.length > 0,
				services: enableDockerServices(selected),
			},
		};
	}

	if (flags.docker === true) {
		return {
			...layers,
			docker: dockerLayerForNeeded(layers, true),
		};
	}

	return layers;
}

function extraFlagName(extra: keyof StarterLayers['extras']): string {
	if (extra === 'emailVerification') {
		return 'email-verification';
	}

	if (extra === 'oauthGithub') {
		return 'oauth-github';
	}

	if (extra === 'oidc') {
		return 'oidc';
	}

	return extra;
}

function dropInapplicableExtras(layers: StarterLayers, flags: ParsedFlags): void {
	for (const key of Object.keys(layers.extras) as Array<keyof StarterLayers['extras']>) {
		if (extraApplies(key, layers.auth, layers.frontend)) {
			continue;
		}

		if (flags.extras[key] === true) {
			console.warn(
				`Ignoring --${extraFlagName(key)}: unavailable with ${layers.frontend}/${layers.auth}.`,
			);
		}

		layers.extras[key] = false;
	}
}

function applyFlagOverrides(base: StarterLayers, flags: ParsedFlags): StarterLayers {
	const next: StarterLayers = {
		...base,
		...(flags.passkeys ? { passkeys: true } : {}),
		...(flags.ci ? { ci: flags.ci } : {}),
		...(flags.registration !== undefined ? { registration: flags.registration } : {}),
		tenancy: flags.tenancy ?? base.tenancy,
		cache: flags.cache ?? base.cache,
		queue: flags.queue ?? base.queue,
		mail: flags.mail ?? base.mail,
		extras: { ...base.extras, ...flags.extras },
	};

	dropInapplicableExtras(next, flags);

	return reconcileDocker(applyDockerFlags(next, flags));
}

function layersFromFlags(flags: ParsedFlags): StarterLayers {
	const layers = defaultLayers();

	layers.extras.mfa = true;
	layers.extras.emailVerification = true;
	layers.frontend = flags.frontend ?? layers.frontend;

	if (layers.frontend === 'api' && flags.apiTokens) {
		console.warn('Ignoring --api-tokens: API apps already use bearer tokens.');
	}

	layers.auth = layers.frontend === 'api' ? 'token' : flags.apiTokens ? 'cookie-token' : 'cookie';

	return applyFlagOverrides(layers, flags);
}

export type { ParsedFlags };
export {
	applyFlagOverrides,
	dockerFlagsProvided,
	layersFromFlags,
	parseCreateStrataArgs,
	parseDockerServiceList,
	usage,
};
