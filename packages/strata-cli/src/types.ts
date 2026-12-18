type StrataCommand = (...args: string[]) => Promise<void> | void;

type StrataCommandLoader = () => Promise<StrataCommand>;

type StrataCommandMap = Record<string, StrataCommandLoader>;

type StrataFileConfig = {
	application?: string;
	schedule?: string;
	preload?: string;
	server?: string;
	modulesDirectory?: string;
	commands?: string;
	migrateStatus?: string;
	rollback?: string;
	migrate?: string;
	fresh?: string;
};

type StrataAppConfig = {
	root: string;
	application?: string;
	schedule?: string;
	preload?: string;
	server?: string;
	modulesDirectory?: string;
	commandsModule?: string;
	migrateStatus?: string;
	rollback?: string;
	migrate?: string;
	fresh?: string;
};

/** How the CLI documents and validates one command's arguments. */
type CommandContract = {
	readonly description: string;
	readonly usage?: string;
	readonly flags?: readonly string[];
	/** Options that take a separate argument, optionally also accepting =value. */
	readonly values?: readonly string[];
	/** Options that accept only the --option=value form. */
	readonly inline?: readonly string[];
	readonly maxPositionals?: number;
	/** The command runs only with exactly one --force. */
	readonly confirmDeletion?: boolean;
	/** Outside local, development and test environments the command runs only with --force. */
	readonly confirmOutsideLocal?: boolean;
	/** Arguments after `--` are positionals even when they start with a dash. */
	readonly literalPositionals?: boolean;
	/** Single-letter flags that combine after one dash: `mfsc` accepts -m, -fs and -mfsc. */
	readonly shortFlags?: string;
	/** Appended to the error for an unknown option, e.g. the options the command does support. */
	readonly optionHint?: string;
	/** The first positional names a script, which receives every argument after it unparsed. */
	readonly passThrough?: boolean;
};

type CommandContracts = Readonly<Record<string, CommandContract>>;

type RunCliOptions = {
	argv?: string[];
	cwd?: string;
	commands?: StrataCommandMap;
	/** Help text and argument contracts for entries of `commands`; they replace built-in ones. */
	contracts?: CommandContracts;
	skipBoot?: boolean;
	exitProcess?: boolean;
};

export type {
	CommandContract,
	CommandContracts,
	RunCliOptions,
	StrataAppConfig,
	StrataCommand,
	StrataCommandLoader,
	StrataCommandMap,
	StrataFileConfig,
};
