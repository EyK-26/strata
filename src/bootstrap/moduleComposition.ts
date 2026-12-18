import type { DatabaseDefinition } from '@getstrata/core/database/bindings';

import type { AppModule } from './contracts';

type ModelEntry = NonNullable<DatabaseDefinition['models']>[number];

type RoleAbilities = (role: string) => string[];

/** The account roles a module grants abilities to, as the framework's catalog names them. */
const MODULE_ABILITY_ROLES = Object.freeze(['admin', 'member'] as const);

/** One ability name, by the rule workspace grants follow; never the `*` wildcard. */
const ABILITY_NAME = /^\w[\w.:-]{0,99}$/;

/** Validates a module's `models` and `abilities` declarations. */
function assertModuleDeclarations(module: object, location: string): void {
	const models = 'models' in module ? module.models : undefined;

	if (models !== undefined && !Array.isArray(models)) {
		throw new TypeError(`Invalid models at ${location}.`);
	}

	const abilities: unknown = 'abilities' in module ? module.abilities : undefined;

	if (abilities === undefined) {
		return;
	}

	if (!abilities || typeof abilities !== 'object' || Array.isArray(abilities)) {
		throw new TypeError(`Invalid abilities at ${location}.`);
	}

	for (const [role, granted] of Object.entries(abilities)) {
		if (!MODULE_ABILITY_ROLES.some((known) => known === role)) {
			throw new TypeError(`Invalid abilities at ${location}: "${role}" is not admin or member.`);
		}

		if (
			!Array.isArray(granted) ||
			granted.some((ability) => typeof ability !== 'string' || !ABILITY_NAME.test(ability))
		) {
			throw new TypeError(
				`Invalid abilities at ${location}: ${role} must list individual ability names.`,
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
			throw new Error(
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

/** What the modules grant: `member` abilities also reach administrators. */
interface ModuleAbilityGrants {
	readonly admin: readonly string[];
	readonly member: readonly string[];
}

/**
 * Collects the modules' ability grants. Each ability has one owner: one the application already
 * grants to an account role (through `auth.roleAbilities` or the framework's catalog), or that
 * another module declares, is refused with both owners.
 */
function composeModuleAbilities(
	modules: readonly AppModule[],
	application: RoleAbilities,
): ModuleAbilityGrants {
	const grants: Record<(typeof MODULE_ABILITY_ROLES)[number], string[]> = {
		admin: [],
		member: [],
	};

	const declaring = modules.filter((module) => module.abilities !== undefined);

	if (declaring.length) {
		const granted = new Set(MODULE_ABILITY_ROLES.flatMap((role) => application(role)));

		const owners = new Map<string, string>();

		for (const module of declaring) {
			for (const role of MODULE_ABILITY_ROLES) {
				for (const ability of module.abilities?.[role] ?? []) {
					if (granted.has(ability)) {
						throw new Error(
							`Ability "${ability}" of module "${module.name}" is already granted by the application's role abilities; declare it in one place.`,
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
					grants[role].push(ability);
				}
			}
		}
	}

	return Object.freeze({
		admin: Object.freeze(grants.admin),
		member: Object.freeze(grants.member),
	});
}

/** The application's role abilities and the modules' grants; the application's own without any. */
function withModuleAbilities(
	application: RoleAbilities,
	grants: ModuleAbilityGrants,
): RoleAbilities {
	if (!grants.admin.length && !grants.member.length) {
		return application;
	}

	const administrators = Object.freeze([...grants.member, ...grants.admin]);

	return (role) => [
		...application(role),
		...(role === 'admin' ? administrators : role === 'member' ? grants.member : []),
	];
}

export type { ModuleAbilityGrants };
export {
	assertModuleDeclarations,
	composeModuleAbilities,
	composeModuleModels,
	withModuleAbilities,
};
