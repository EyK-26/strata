import type { ApplicationCommand } from '@getstrata/bootstrap/contracts';

type StrataCommand = (...args: string[]) => Promise<void> | void;

type StrataCommandLoader = () => Promise<StrataCommand>;

type StrataCommandMap = Record<string, StrataCommandLoader>;

type CommandCapabilities = { readonly views?: boolean; readonly redisQueue?: boolean };

type ApplicationCommandMap = Readonly<Record<string, ApplicationCommand>>;

type StrataFileConfig = {
	application?: string;
	schedule?: string;
	preload?: string;
	server?: string;
	modulesDirectory?: string;
	commands?: string;
	capabilities?: CommandCapabilities;
	/** The development seed: a module that exports seed(environment). */
	seed?: string;
};

type StrataAppConfig = {
	root: string;
	application?: string;
	schedule?: string;
	preload?: string;
	server?: string;
	modulesDirectory?: string;
	commandsModule?: string;
	capabilities?: CommandCapabilities;
	seed?: string;
};

type CommandArgument = NonNullable<ApplicationCommand['arguments']>[number] & {
	/** The last argument, taking every remaining positional. */
	readonly variadic?: boolean;
};

type CommandOption = NonNullable<ApplicationCommand['options']>[string] & {
	/** The usage line names it. */
	readonly required?: boolean;
	/** A flag that also accepts --option=value. */
	readonly optionalValue?: boolean;
};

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
	/** The command runs only with exactly one --force. */
	readonly confirmDeletion?: boolean;
	/** Outside local, development and test environments the command runs only with --force. */
	readonly confirmOutsideLocal?: boolean;
	/** Arguments after `--` are positionals even when they start with a dash. */
	readonly literalPositionals?: boolean;
	/** `--` and everything after it reaches the handler unparsed. */
	readonly forwardsRest?: boolean;
	/** The first positional names a script, which receives every argument after it unparsed. */
	readonly passThrough?: boolean;
};

type CommandContracts = Readonly<Record<string, CommandContract>>;

type RunCliOptions = {
	argv?: string[];
	cwd?: string;
	commands?: StrataCommandMap;
	/** Definitions of the programmatic handlers; each needs one unless it replaces a built-in. */
	contracts?: CommandContracts;
	/** Explicit override for a programmatic CLI embedding. Application registries reserve built-ins. */
	allowBuiltinOverrides?: boolean;
	skipBoot?: boolean;
	exitProcess?: boolean;
};

export type {
	ApplicationCommand,
	ApplicationCommandMap,
	CommandArgument,
	CommandCapabilities,
	CommandContract,
	CommandContracts,
	CommandOption,
	RunCliOptions,
	StrataAppConfig,
	StrataCommand,
	StrataCommandLoader,
	StrataCommandMap,
	StrataFileConfig,
};
