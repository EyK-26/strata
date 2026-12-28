import type { ApplicationCommand, NamedCommand } from '#bootstrap/contracts';

type CommandCapabilities = { readonly views?: boolean; readonly redisQueue?: boolean };

type ApplicationCommandMap = Readonly<Record<string, ApplicationCommand>>;

type StrataAppConfig = {
	root: string;
	application?: string;
	capabilities?: CommandCapabilities;
	seed?: string;
};

type CommandArgument = NonNullable<ApplicationCommand['arguments']>[number];

type CommandOption = NonNullable<ApplicationCommand['options']>[string] & {
	/** The only values a string option takes. */
	readonly choices?: readonly string[];
};

/** A command line as its definition reads it, keyed by the declared names. */
type ParsedArguments = {
	readonly args: Readonly<Record<string, string | undefined>>;
	/** What the command passes on unread: see `passThrough` and `forwardsRest`. */
	readonly rest: readonly string[];
	readonly options: Readonly<Record<string, string | boolean | undefined>>;
};

type CommandLine = ParsedArguments & { readonly help: boolean; readonly verbose: boolean };

/** What a command runs with. */
type CommandInput = ParsedArguments & {
	/** The environment the command line was started in. */
	readonly environment: Readonly<Record<string, string | undefined>>;
};

type RunCommand = (app: StrataAppConfig, input: CommandInput) => unknown;

/** What the CLI documents and validates about one command: `list`, `help` and parsing read it. */
type CommandContract = {
	readonly description: string;
	readonly arguments?: readonly CommandArgument[];
	readonly options?: Readonly<Record<string, CommandOption>>;
	readonly examples?: readonly string[];
	/** What `help` says beyond the description. */
	readonly notes?: string;
	/** A file under the repository's docs directory. */
	readonly guide?: string;
	/** Every argument the command does not declare is passed on unread, as is all after `--`. */
	readonly forwardsRest?: boolean;
	/** The first positional names a script, which receives every argument after it unparsed. */
	readonly passThrough?: boolean;
};

type CommandContracts = Readonly<Record<string, CommandContract>>;

/** One entry of the command table. */
type CommandDefinition = CommandContract & {
	readonly name: string;
	readonly capability?: 'redisQueue' | 'views';
	/** Offered only where there is a src/app.ts; any other command runs in any directory. */
	readonly inApplication?: boolean;
	/** Loads what the command runs; `list` and `help`, which describe commands, have none. */
	readonly load?: () => Promise<RunCommand>;
};

export type {
	ApplicationCommand,
	ApplicationCommandMap,
	CommandArgument,
	CommandContract,
	CommandContracts,
	CommandDefinition,
	CommandInput,
	CommandLine,
	CommandOption,
	NamedCommand,
	ParsedArguments,
	RunCommand,
	StrataAppConfig,
};
