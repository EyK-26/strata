/** What the command line runs for an application besides a boot of its own. */

import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import type { DatabaseDefinition } from '#core/database/bindings';
import { modelEncryptedColumns } from '#core/database/modelAuthoring';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';

import {
	createWorkspace,
	type InitialAdminInput,
	provisionInitialAdmin,
	resetAccountMfa,
} from '../accountCommands';
import type { AccountDirectoryDefinition } from '../auth/accountDirectory';
import { bootRefusal } from '../bootRefusal';
import { rotateEncryption } from '../encryptionRotation';
import { composeModuleModels } from '../moduleComposition';
import { withDatabaseConnection } from '../resolvedDatabase';

import { accountSettingsOptions } from './accountServices';
import type { BootstrappedApp } from './boot';
import { unmetCapabilities } from './capabilities';
import {
	type BootEnvironment,
	resolveBootConfiguration,
	resolveBootEnvironment,
} from './configure';
import type { ResolvedDefinition } from './resolvedDefinition';

type Environment = Readonly<Record<string, string | undefined>>;

/** Boots the application in command mode in an environment already resolved. */
type CommandBoot = (environment: BootEnvironment) => Promise<BootstrappedApp>;

/** What `migrations.readModels` of `defineApplication` hands its callback. */
export interface RegisteredModels {
	readonly models: NonNullable<DatabaseDefinition['models']>;
	execute<Row>(query: { text: string; params: unknown[] }): Promise<readonly Row[]>;
}

/** What `strata auth:provision-admin` and the other account commands run. */
export interface AccountCommands {
	/** With workspaces, the first admin is provisioned into an existing one. */
	readonly workspaceRequired: boolean;
	readonly createWorkspace?: (
		slug: string,
		environment: Environment,
		/** The email of the account that becomes the owner. */
		owner?: string,
	) => Promise<WorkspaceContext>;
	/** Present only when the definition sets `auth.initialAdmin`. */
	readonly provisionInitialAdmin?: (
		input: InitialAdminInput,
		environment: Environment,
	) => Promise<{ readonly otpauth: string } | undefined>;
	/** Operator-only recovery after verifying a user's identity out of band. */
	readonly resetMfa?: (email: string, environment: Environment) => Promise<void>;
}

/** Every model a boot registers, read from its files. */
async function registeredModels({ files }: ResolvedDefinition, environment: Environment) {
	return composeModuleModels(
		await files.models({ environment }),
		await files.modules({ environment }),
	);
}

/**
 * Resolve `environment` the way a boot does, with this application's defaults, and apply the
 * same validation and production rules, without connecting or starting anything. Throws what
 * the boot would throw; prints the boot's production warnings.
 */
export function checkEnvironment(definition: ResolvedDefinition, environment: Environment): void {
	const resolved = resolveBootEnvironment(definition, environment);

	resolveBootConfiguration(definition, resolved, true);

	const unconfigured = unmetCapabilities(resolved.env, definition.accounts.capabilities);

	if (unconfigured) {
		throw bootRefusal(unconfigured);
	}

	definition.accounts.checkSettings?.(
		accountSettingsOptions(definition, resolved.env, resolved.production),
	);
}

/**
 * The part of `checkEnvironment` that needs the model files: a boot refuses a model with
 * encrypted columns when the keyring is missing.
 */
export async function checkModelKeys(
	definition: ResolvedDefinition,
	environment: Environment,
): Promise<void> {
	if (resolveFieldEncryptionKeyring(resolveBootEnvironment(definition, environment).env)) {
		return;
	}

	const encrypted = (await registeredModels(definition, environment)).find((model) =>
		modelEncryptedColumns(model),
	);

	if (encrypted) {
		throw bootRefusal(
			`Set KMS_ENCRYPTION_KEYRING: the ${String(Reflect.get(encrypted, 'name'))} model declares encrypted columns.`,
		);
	}
}

/**
 * Give `work` the models this application registers and a connection of the runtime role,
 * without booting: no provider registers or boots, and no queue, cache, Redis or server starts.
 * Module files are imported for the models they declare. The connection closes on every path.
 */
export async function readModels<T>(
	definition: ResolvedDefinition,
	environment: Environment,
	work: (registered: RegisteredModels) => Promise<T>,
): Promise<T> {
	const { dbOptions } = resolveBootConfiguration(
		definition,
		resolveBootEnvironment(definition, environment),
		false,
	);

	const models = Object.freeze([...(await registeredModels(definition, environment))]);

	return withDatabaseConnection(dbOptions, (execute) => work({ models, execute }));
}

/** The account commands this application's `auth` has, each over a command boot of its own. */
export function accountCommands(
	definition: ResolvedDefinition,
	boot: CommandBoot,
): AccountCommands | undefined {
	const { accounts: directory, initialAdmin } = definition.accounts;

	if (!directory) {
		return undefined;
	}

	const options = (accounts: AccountDirectoryDefinition, environment: Environment) => {
		const resolved = resolveBootEnvironment(definition, environment);

		return { accounts, environment: resolved.env, boot: () => boot(resolved) };
	};

	return Object.freeze({
		workspaceRequired: directory.workspaces,
		...(directory.workspaces
			? {
					createWorkspace: (slug: string, environment: Environment, owner?: string) =>
						createWorkspace(options(directory, environment), slug, owner),
				}
			: {}),
		...(initialAdmin === true
			? {
					provisionInitialAdmin: (input: InitialAdminInput, environment: Environment) =>
						provisionInitialAdmin(options(directory, environment), input),
				}
			: {}),
		...(directory.schema.mfa
			? {
					resetMfa: (email: string, environment: Environment) =>
						resetAccountMfa(options(directory, environment), email),
				}
			: {}),
	});
}

/** `strata encryption:rotate`: every encrypted column of the registered models. */
export function rotateStoredEncryption(
	definition: ResolvedDefinition,
	boot: CommandBoot,
	environment: Environment,
) {
	const resolved = resolveBootEnvironment(definition, environment);

	return rotateEncryption({
		environment: resolved.env,
		boot: () => boot(resolved),
		workspaces: definition.workspaces,
		mfa: definition.accounts.accounts?.schema.mfa === true,
		webhooks: definition.webhooks === true,
	});
}
