import { resolveAbilitiesForRole } from '#core/auth/abilityCatalog';
import { isPolicyClass } from '#core/auth/policy';
import type { DatabaseDefinition } from '#core/database/bindings';
import type { RegisteredRoute, RouteRecord } from '#core/openapi/registeredRoute';
import { requiresSignIn } from '#core/openapi/routeLabels';

import { bootRefusal } from './bootRefusal';
import type { AppModule } from './contracts';
import { isListener } from './listeners';
import type { ModuleAdminGrants, ModuleWorkspaceGrants } from './membershipService';

type ModelEntry = NonNullable<DatabaseDefinition['models']>[number];

type RoleAbilities = (role: string) => string[];

/** The account roles a module grants abilities to, as the framework's catalog names them. */
const MODULE_ABILITY_ROLES = Object.freeze(['admin', 'member'] as const);

/** The workspace roles a module grants abilities to; its `member` grants reach every one. */
const MODULE_WORKSPACE_ROLES = Object.freeze(['admin', 'owner'] as const);

/** One ability name, by the rule workspace grants follow; never the `*` wildcard. */
const ABILITY_NAME = /^\w[\w.:-]{0,99}$/;

function isRecord(value: unknown): value is object {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertAbilityNames(granted: unknown, location: string, role: string): void {
	if (
		!Array.isArray(granted) ||
		granted.some((ability) => typeof ability !== 'string' || !ABILITY_NAME.test(ability))
	) {
		throw new TypeError(
			`Invalid abilities at ${location}: ${role} must list individual ability names.`,
		);
	}
}

/** Validates `abilities.workspace`: ability names under the workspace `admin` and `owner` roles. */
function assertWorkspaceAbilities(workspace: unknown, location: string): void {
	if (!isRecord(workspace)) {
		throw new TypeError(
			`Invalid abilities at ${location}: workspace must map workspace roles to ability names.`,
		);
	}

	for (const [role, granted] of Object.entries(workspace)) {
		if (!MODULE_WORKSPACE_ROLES.some((known) => known === role)) {
			throw new TypeError(
				`Invalid abilities at ${location}: workspace "${role}" is not admin or owner; a module's member abilities already reach every workspace role.`,
			);
		}

		assertAbilityNames(granted, location, `workspace.${role}`);
	}
}

/** Validates a module's declaration lists and abilities. */
function assertModuleDeclarations(module: object, location: string): void {
	for (const name of ['models', 'policies', 'jobs', 'listeners', 'commands'] as const) {
		const declarations: unknown = Reflect.get(module, name);

		if (declarations !== undefined && !Array.isArray(declarations)) {
			throw new TypeError(`Invalid ${name} at ${location}: list them in an array.`);
		}
	}

	const policies: unknown = Reflect.get(module, 'policies');

	if (Array.isArray(policies) && !policies.every(isPolicyClass)) {
		throw new TypeError(`Invalid policies at ${location}: list classes that extend Policy.`);
	}

	const listeners: unknown = Reflect.get(module, 'listeners');

	if (Array.isArray(listeners) && !listeners.every(isListener)) {
		throw new TypeError(
			`Invalid listener in ${location}: use defineModelListener, defineEventListener or defineDurableListener.`,
		);
	}

	const abilities: unknown = 'abilities' in module ? module.abilities : undefined;

	if (abilities === undefined) {
		return;
	}

	if (!isRecord(abilities)) {
		throw new TypeError(`Invalid abilities at ${location}.`);
	}

	for (const [role, granted] of Object.entries(abilities)) {
		if (role === 'workspace') {
			assertWorkspaceAbilities(granted, location);
		} else if (MODULE_ABILITY_ROLES.some((known) => known === role)) {
			assertAbilityNames(granted, location, role);
		} else {
			throw new TypeError(
				`Invalid abilities at ${location}: "${role}" is not admin, member or workspace.`,
			);
		}
	}
}

/**
 * The application's models followed by each module's, in module order. A model registered
 * twice, by the application and a module, by two modules or twice by one, is refused with its
 * owners. Distinct models that share a name are refused by the model registry.
 */
function composeModuleModels(
	application: readonly ModelEntry[],
	modules: readonly AppModule[],
): readonly ModelEntry[] {
	const owners = new Map<ModelEntry, string>();

	const claim = (model: ModelEntry, owner: string) => {
		const previous = owners.get(model);

		if (previous !== undefined) {
			throw bootRefusal(
				`Model "${String(Reflect.get(model, 'name'))}" is registered by ${previous} and by ${owner}; register it once.`,
			);
		}

		owners.set(model, owner);
	};

	for (const model of application) {
		claim(model, 'the application');
	}

	for (const module of modules) {
		for (const model of module.models ?? []) {
			claim(model, `module "${module.name}"`);
		}
	}

	return Object.freeze([...owners.keys()]);
}

/**
 * What the modules grant: `member` abilities also reach administrators. `workspace` holds the
 * grants of each workspace role, the owners' including the administrators'.
 */
interface ModuleAbilityGrants {
	readonly admin: readonly string[];
	readonly member: readonly string[];
	readonly workspace: ModuleWorkspaceGrants;
	/** The `admin` grants by module, for account services to refuse where they reach no one. */
	readonly adminByModule: ModuleAdminGrants;
}

/**
 * Collects the modules' ability grants. `derived` abilities, those of the application's own
 * `resource()` routes, reach members unless someone declares the name. Each ability has one
 * owner: one the framework already grants to an account role, or that another module declares,
 * is refused. Workspace grants need workspace roles:
 * an application whose tenancy is `none` refuses them. Account services refuse a workspace grant
 * the application's own workspace grants already hold.
 */
function composeModuleAbilities(
	modules: readonly AppModule[],
	tenancy: 'none' | 'rls',
	derived: readonly string[] = [],
): ModuleAbilityGrants {
	const grants: Record<'admin' | 'member' | 'workspaceAdmin' | 'workspaceOwner', string[]> = {
		admin: [],
		member: [],
		workspaceAdmin: [],
		workspaceOwner: [],
	};

	const declaring = modules.filter((module) => module.abilities !== undefined);

	if (declaring.length || derived.length) {
		const granted = new Set(MODULE_ABILITY_ROLES.flatMap((role) => resolveAbilitiesForRole(role)));

		const owners = new Map<string, string>();

		for (const module of declaring) {
			const workspace = module.abilities?.workspace;

			if (workspace !== undefined && tenancy === 'none') {
				throw new Error(
					`Module "${module.name}" grants workspace abilities, but the application's tenancy is none; workspace roles exist only in RLS applications.`,
				);
			}

			for (const [target, declared] of [
				[grants.admin, module.abilities?.admin],
				[grants.member, module.abilities?.member],
				[grants.workspaceAdmin, workspace?.admin],
				[grants.workspaceOwner, workspace?.owner],
			] as const) {
				for (const ability of declared ?? []) {
					if (granted.has(ability)) {
						throw new Error(
							`Ability "${ability}" of module "${module.name}" is already granted by the framework; remove it from the module.`,
						);
					}

					const previous = owners.get(ability);

					if (previous !== undefined) {
						throw new Error(
							previous === module.name
								? `Ability "${ability}" is listed twice by module "${module.name}".`
								: `Ability "${ability}" is declared by module "${previous}" and by module "${module.name}"; declare it in one place.`,
						);
					}

					owners.set(ability, module.name);
					target.push(ability);
				}
			}
		}

		grants.member.push(
			...new Set(derived.filter((ability) => !granted.has(ability) && !owners.has(ability))),
		);
	}

	const adminByModule = declaring.flatMap((module) =>
		module.abilities?.admin?.length
			? [
					Object.freeze({
						module: module.name,
						abilities: Object.freeze([...module.abilities.admin]),
					}),
				]
			: [],
	);

	return Object.freeze({
		admin: Object.freeze(grants.admin),
		member: Object.freeze(grants.member),
		adminByModule: Object.freeze(adminByModule),
		workspace: Object.freeze({
			admin: Object.freeze([...grants.workspaceAdmin]),
			owner: Object.freeze([...grants.workspaceAdmin, ...grants.workspaceOwner]),
		}),
	});
}

/** The framework's role abilities and the modules' grants; the framework's own without any. */
function withModuleAbilities(grants: ModuleAbilityGrants): RoleAbilities {
	if (!grants.admin.length && !grants.member.length) {
		return resolveAbilitiesForRole;
	}

	const administrators = Object.freeze([...grants.member, ...grants.admin]);

	return (role) => [
		...resolveAbilitiesForRole(role),
		...(role === 'admin' ? administrators : role === 'member' ? grants.member : []),
	];
}

/** Whether the route has a use only in an application with accounts. */
function needsAccounts(record: RouteRecord): boolean {
	return (
		requiresSignIn(record) ||
		record.auth === 'guest' ||
		record.audience === 'scim' ||
		record.tokens === 'identity'
	);
}

/** Without accounts nobody can satisfy these routes: refuse the boot. */
function assertNoSignInRoutes(routes: readonly RegisteredRoute[]): void {
	const route = routes.find(({ record }) => record && needsAccounts(record));

	if (route) {
		throw bootRefusal(
			`Route ${route.method} ${route.path} requires sign-in but the application has no auth. Add "auth" to defineApplication, or drop the restriction (resource() actions always require sign-in).`,
		);
	}
}

/**
 * A route asking for an ability no role holds answers 403 to everyone it asks: refuse the boot.
 * A token ability is only asked of applications that issue tokens.
 */
function assertGrantedAbilities(
	routes: readonly RegisteredRoute[],
	granted: readonly string[],
	{ tokens }: { readonly tokens: boolean },
): void {
	const held = new Set(granted);

	for (const { record } of routes) {
		const declared = record?.declared;

		const missing = [record?.ability, tokens ? record?.tokenAbility : undefined].find(
			(ability) => ability !== undefined && !held.has(ability),
		);

		if (declared && missing !== undefined) {
			throw bootRefusal(
				`Route "${declared.name}" requires the ability "${missing}", which no role holds. Grant it in "abilities" of src/modules/${declared.module ?? '<name>'}/index.ts or, for workspace roles, in "workspaceGrants" of src/config/auth.ts.`,
			);
		}
	}
}

export {
	assertGrantedAbilities,
	assertModuleDeclarations,
	assertNoSignInRoutes,
	composeModuleAbilities,
	composeModuleModels,
	withModuleAbilities,
};
