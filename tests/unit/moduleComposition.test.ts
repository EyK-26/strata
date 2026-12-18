/**
 * Self-contained modules: a module declares its own models and ability grants, and every
 * declaration is validated at discovery and owned once across the application and its modules.
 */
import { describe, expect, test } from 'bun:test';

import type { AppModule } from '@getstrata/bootstrap/contracts';
import { ensureModulesLoaded } from '@getstrata/bootstrap/discoverModules';
import { resolveAbilitiesForRole } from '@getstrata/core/auth/abilityCatalog';
import { defineModel, field } from '@getstrata/core/database/model';

import {
	composeModuleAbilities,
	composeModuleModels,
	withModuleAbilities,
} from '../../src/bootstrap/moduleComposition';

class First extends defineModel({ table: 'firsts', fields: { id: field.number() } }) {}

class Second extends defineModel({ table: 'seconds', fields: { id: field.number() } }) {}

describe('module declarations at discovery', () => {
	test('accept models and abilities', async () => {
		const [module] = await ensureModulesLoaded({
			manifest: [
				{ name: 'notes', models: [First], abilities: { admin: ['notes:delete'], member: [] } },
			],
		});

		expect(module?.models).toEqual([First]);
		expect(module?.abilities).toEqual({ admin: ['notes:delete'], member: [] });
	});

	test.each([
		['models that are not a list', { models: First }, 'Invalid models at module manifest[0].'],
		['abilities that are a list', { abilities: ['notes:list'] }, 'Invalid abilities at'],
		['null abilities', { abilities: null }, 'Invalid abilities at'],
		['string abilities', { abilities: 'notes:list' }, 'Invalid abilities at'],
		['an unknown role', { abilities: { owner: ['notes:list'] } }, '"owner" is not admin or member'],
		['a role without a list', { abilities: { member: 'notes:list' } }, 'member must list'],
		['the wildcard', { abilities: { admin: ['*'] } }, 'admin must list individual ability names'],
		['an empty name', { abilities: { admin: [''] } }, 'admin must list individual ability names'],
		['a name with a space', { abilities: { member: ['notes list'] } }, 'member must list'],
		['a name over 100 characters', { abilities: { member: ['n'.repeat(101)] } }, 'member must'],
		['a non-string name', { abilities: { member: [7] } }, 'member must list'],
	] as const)('refuse %s', async (_label, declaration, message) => {
		await expect(
			ensureModulesLoaded({ manifest: [{ name: 'notes', ...declaration } as never] }),
		).rejects.toThrow(message);
	});
});

describe('module models', () => {
	test('follow the application models in module order, frozen', () => {
		const models = composeModuleModels([First], [{ name: 'a' }, { name: 'b', models: [Second] }]);

		expect(models).toEqual([First, Second]);
		expect(Object.isFrozen(models)).toBe(true);
	});

	test('refuse a model one module lists twice', () => {
		expect(() => composeModuleModels([], [{ name: 'a', models: [First, First] }])).toThrow(
			'Model "First" is registered by module "a" and by module "a"; register it once.',
		);
	});
});

describe('module abilities', () => {
	test('without module abilities, the application resolver is kept and not called', () => {
		let calls = 0;

		const application = (role: string) => {
			calls++;

			return resolveAbilitiesForRole(role);
		};

		const grants = composeModuleAbilities([{ name: 'a' }], application);

		expect(grants).toEqual({ admin: [], member: [] });
		expect(withModuleAbilities(application, grants)).toBe(application);
		expect(calls).toBe(0);
	});

	test('refuse an ability one module lists twice, in one role or across roles', () => {
		for (const abilities of [
			{ member: ['notes:list', 'notes:list'] },
			{ admin: ['notes:list'], member: ['notes:list'] },
		]) {
			expect(() =>
				composeModuleAbilities([{ name: 'a', abilities }], resolveAbilitiesForRole),
			).toThrow('Ability "notes:list" is listed twice by module "a".');
		}
	});

	test('refuse an ability a custom application resolver already grants', () => {
		const application = (role: string) =>
			role === 'admin' ? ['reports:export'] : role === 'member' ? ['reports:view'] : [];

		for (const ability of ['reports:export', 'reports:view']) {
			const modules: AppModule[] = [{ name: 'reports', abilities: { admin: [ability] } }];

			expect(() => composeModuleAbilities(modules, application)).toThrow(
				`Ability "${ability}" of module "reports" is already granted by the application's role abilities`,
			);
		}
	});

	test('grant member abilities to members and administrators, admin abilities to administrators', () => {
		const grants = composeModuleAbilities(
			[
				{ name: 'a', abilities: { member: ['a:list'], admin: ['a:delete'] } },
				{ name: 'b', abilities: { member: ['b:list'] } },
			],
			() => [],
		);

		const resolve = withModuleAbilities((role) => [`${role}:own`], grants);

		expect(resolve('member')).toEqual(['member:own', 'a:list', 'b:list']);
		expect(resolve('admin')).toEqual(['admin:own', 'a:list', 'b:list', 'a:delete']);
		expect(resolve('guest')).toEqual(['guest:own']);
		expect(Object.isFrozen(grants.admin) && Object.isFrozen(grants.member)).toBe(true);
	});
});
