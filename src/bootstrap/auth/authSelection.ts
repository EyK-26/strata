/** What `defineAuth` accepts, checked where it is written so a typo cannot switch nothing. */
import { bootRefusal } from '../bootRefusal';

type Environment = Readonly<Record<string, string | undefined>>;

/** A capability that is on, off, or decided from the environment each boot receives. */
export type CapabilitySwitch = boolean | ((environment: Environment) => boolean);

/** Capabilities that add no table and no model, so each boot may decide them. */
export const SWITCHABLE = ['registration', 'github', 'oidc', 'saml', 'scim'] as const;

export type SwitchableCapability = (typeof SWITCHABLE)[number];

/** Capabilities the account schema and directory are built from: fixed in code. */
const FIXED = ['mfa', 'emailVerification', 'passkeys', 'encryptEmail'] as const;

const GUARDS = ['api', 'session'];

const KEYS = [
	'guards',
	'model',
	...SWITCHABLE,
	...FIXED,
	'workspaceGrants',
	'roleAbilities',
	'apiTokenScheme',
];

function quoted(values: readonly string[]): string {
	return values.map((value) => `"${value}"`).join(', ');
}

/** Refuse an unknown key, guard or flag value; `guards` defaults to the session guard. */
export function checkAuthSelection(config: object): readonly string[] {
	const refuse = (message: string) => bootRefusal(`defineAuth: ${message}`);

	for (const key of Object.keys(config)) {
		if (!KEYS.includes(key)) {
			throw refuse(`unknown key "${key}". Allowed keys: ${quoted(KEYS)}.`);
		}
	}

	const value = (key: string): unknown => Reflect.get(config, key);

	for (const key of SWITCHABLE) {
		if (!['undefined', 'boolean', 'function'].includes(typeof value(key))) {
			throw refuse(`"${key}" must be true, false or a function of the environment.`);
		}
	}

	for (const key of FIXED) {
		if (!['undefined', 'boolean'].includes(typeof value(key))) {
			throw refuse(`"${key}" must be true or false.`);
		}
	}

	if (!['undefined', 'function'].includes(typeof value('model'))) {
		throw refuse('"model" must be your users model class, such as User.');
	}

	const guards: unknown = value('guards') ?? ['session'];

	if (
		!Array.isArray(guards) ||
		new Set(guards).size !== guards.length ||
		guards.some((guard) => !GUARDS.includes(guard))
	) {
		throw refuse(`"guards" must list distinct values among ${quoted(GUARDS)}.`);
	}

	return Object.freeze([...guards]);
}

/** Every switch decided for one environment. */
export function resolveSwitches<T extends object>(
	selection: T,
	environment: Environment,
): T & Partial<Record<SwitchableCapability, boolean>> {
	const resolved: Partial<Record<SwitchableCapability, boolean>> = {};

	for (const key of SWITCHABLE) {
		const value: unknown = Reflect.get(selection, key);

		if (typeof value === 'function') {
			const decided: unknown = value(environment);

			if (typeof decided !== 'boolean') {
				throw bootRefusal(`defineAuth: "${key}" returned something other than true or false.`);
			}

			resolved[key] = decided;
		}
	}

	return { ...selection, ...resolved };
}
