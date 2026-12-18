import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

/** Ecosystems GitHub documents `groups.<name>.dependency-type` for (dependabot-options-reference). */
const DEPENDENCY_TYPE_GROUP_ECOSYSTEMS = ['bundler', 'composer', 'mix', 'maven', 'npm', 'pip'];

/** Ecosystems GitHub documents `versioning-strategy` for (dependabot-options-reference). */
const VERSIONING_STRATEGY_ECOSYSTEMS = [
	'bundler',
	'cargo',
	'composer',
	'helm',
	'mix',
	'npm',
	'pip',
	'pub',
	'uv',
];

/** Lockfiles Dependabot's npm ecosystem reads; it ignores bun.lock. */
const NPM_LOCKFILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];

test('dependabot updates JavaScript dependencies through the ecosystem of the committed lockfile', () => {
	const config: unknown = Bun.YAML.parse(readFileSync('.github/dependabot.yml', 'utf8'));

	const listed: unknown =
		typeof config === 'object' && config !== null ? Reflect.get(config, 'updates') : undefined;

	const updates: unknown[] = Array.isArray(listed) ? listed : [];

	const ecosystems = updates.map((update) =>
		typeof update === 'object' && update !== null
			? String(Reflect.get(update, 'package-ecosystem'))
			: '',
	);

	expect(existsSync('bun.lock')).toBe(true);
	expect(NPM_LOCKFILES.filter((lockfile) => existsSync(lockfile))).toEqual([]);
	expect(ecosystems).toContain('bun');
	expect(ecosystems).not.toContain('npm');
});

test('dependabot groups use only options documented for their ecosystem', () => {
	const config: unknown = Bun.YAML.parse(readFileSync('.github/dependabot.yml', 'utf8'));

	const listed: unknown =
		typeof config === 'object' && config !== null ? Reflect.get(config, 'updates') : undefined;

	for (const update of Array.isArray(listed) ? listed : []) {
		const ecosystem = String(Reflect.get(update, 'package-ecosystem'));

		const groups: unknown = Reflect.get(update, 'groups') ?? {};

		for (const group of Object.values(
			typeof groups === 'object' && groups !== null ? groups : {},
		)) {
			if (typeof group === 'object' && group !== null && 'dependency-type' in group) {
				expect(DEPENDENCY_TYPE_GROUP_ECOSYSTEMS).toContain(ecosystem);
			}
		}
	}
});

test('dependabot raises the >= minimums of the private bun workspace', () => {
	const config: unknown = Bun.YAML.parse(readFileSync('.github/dependabot.yml', 'utf8'));

	const listed: unknown =
		typeof config === 'object' && config !== null ? Reflect.get(config, 'updates') : undefined;

	for (const update of Array.isArray(listed) ? listed : []) {
		const ecosystem = String(Reflect.get(update, 'package-ecosystem'));

		if (Reflect.get(update, 'versioning-strategy') !== undefined) {
			expect(VERSIONING_STRATEGY_ECOSYSTEMS).toContain(ecosystem);
		}
	}

	// Without `versioning-strategy`, `auto` applies `increase` to an application, which a private
	// workspace root is; a published (library) root would get `widen`, which leaves `>=` as is.
	const workspace: unknown = JSON.parse(readFileSync('package.json', 'utf8'));

	expect(Reflect.get(Object(workspace), 'private')).toBe(true);
});
