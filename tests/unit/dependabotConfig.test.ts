import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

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
