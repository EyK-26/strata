import { parseArgs } from 'node:util';

import { closest } from '#cli/suggest';

/** Every flag of `create-strata`. `--help` is printed from this table; a choice defaults to its first value. */
const FLAGS = {
	frontend: {
		values: ['react', 'api'],
		help: 'React pages with browser sessions, or a JSON API with bearer tokens',
	},
	tenancy: {
		values: ['none', 'rls'],
		help: 'rls: separate workspaces (tenants) with PostgreSQL row-level security',
	},
	cache: { values: ['array', 'redis'], help: 'Where the cache is kept' },
	queue: { values: ['sync', 'redis'], help: 'sync runs jobs inline; redis needs a worker' },
	mail: { values: ['log', 'smtp'], help: 'Print messages, or send them' },
	ci: {
		values: ['none', 'github'],
		help: 'github: a GitHub Actions workflow that runs the checks',
	},
	registration: { help: 'Allow public signup' },
	passkeys: { help: 'Offer WebAuthn alongside passwords' },
	'api-tokens': { help: 'Tokens for external clients of a React app (an API app has them)' },
	github: { help: 'GitHub sign-in (React)' },
	oidc: { help: 'OpenID Connect sign-in (React)' },
	saml: { help: 'SAML sign-in (React)' },
	scim: { help: 'SCIM user provisioning' },
	billing: { help: 'Stripe subscriptions' },
	webhooks: { help: 'Outbound webhooks' },
	metrics: { help: 'Prometheus metrics at /metrics' },
	yes: { short: 'y', help: 'Ask nothing: the flags given, then the defaults' },
	help: { short: 'h', help: 'Show this help' },
	version: { help: 'Print the version' },
} as const;

type Name = keyof typeof FLAGS;

/** What the command line selected: only the flags given, under their own names. */
type Flags = {
	-readonly [K in Name]?: (typeof FLAGS)[K] extends { values: ReadonlyArray<infer Value> }
		? Value
		: boolean;
} & { directory?: string };

const NAMES = Object.keys(FLAGS) as Name[];

function choices(name: Name): readonly string[] | undefined {
	const flag = FLAGS[name];

	return 'values' in flag ? flag.values : undefined;
}

function short(name: Name): string | undefined {
	const flag = FLAGS[name];

	return 'short' in flag ? flag.short : undefined;
}

function usage(): string {
	const rows = NAMES.map((name) => {
		const values = choices(name);

		const alias = short(name);

		const flag = `${alias ? `-${alias}, ` : ''}--${name}${values ? ` ${values.join('|')}` : ''}`;

		return `  ${flag.padEnd(26)}${FLAGS[name].help}`;
	});

	return `Usage: create-strata [project-name | path] [options]

Scaffold a Strata application on PostgreSQL. The target must be new or an empty
directory (\`.\` scaffolds into the current one). On a terminal, what no flag says
about the directory, the frontend and the workspaces is asked.

Options:
${rows.join('\n')}

Inside a generated project, add a capability with \`bun strata install <name>\`.

Examples:
  bunx create-strata my-app
  bunx create-strata service --frontend api --queue redis --yes
`;
}

function unknownOption(given: string): string {
	const [near] = closest(
		given,
		NAMES.map((name) => `--${name}`),
	);

	return `Unknown option ${given}.${near ? ` Did you mean ${near}?` : ''} Pass --help to list the flags.`;
}

/** The flags of `argv`; refuses what the table does not name, a repeat and a second directory. */
function parseFlags(argv: string[]): Flags {
	const { positionals, tokens } = parseArgs({
		args: argv,
		// Unknown options are refused below, with the nearest name.
		strict: false,
		allowPositionals: true,
		tokens: true,
		options: Object.fromEntries(
			NAMES.map((name) => {
				const alias = short(name);

				return [
					name,
					{ type: choices(name) ? 'string' : 'boolean', ...(alias ? { short: alias } : {}) },
				] as const;
			}),
		),
	});

	const flags: Flags = {};

	const seen = new Set<string>();

	for (const token of tokens) {
		if (token.kind !== 'option') {
			continue;
		}

		const name = NAMES.find((candidate) => candidate === token.name);

		if (!name) {
			throw new Error(unknownOption(token.rawName));
		}

		if (seen.has(name)) {
			throw new Error(`Specify --${name} only once.`);
		}

		seen.add(name);

		const allowed = choices(name);

		if (!allowed) {
			if (token.value !== undefined) {
				throw new Error(`${token.rawName} takes no value.`);
			}
		} else if (!token.value || token.value.startsWith('-')) {
			throw new Error(`Missing value for --${name}. Expected ${allowed.join(', ')}.`);
		} else if (!allowed.includes(token.value)) {
			throw new Error(`Unknown ${name} "${token.value}". Expected ${allowed.join(', ')}.`);
		}

		// Only a value the table allows gets here.
		Object.assign(flags, { [name]: allowed ? token.value : true });
	}

	if (positionals.length > 1) {
		throw new Error(
			`Unexpected argument "${positionals[1]}". Pass one project name or path; options start with --.`,
		);
	}

	if (flags.version && argv.length > 1) {
		throw new Error('Run --version on its own.');
	}

	if (positionals[0]) {
		flags.directory = positionals[0];
	}

	return flags;
}

export type { Flags };
export { FLAGS, parseFlags, usage };
