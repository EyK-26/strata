import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { scaffoldCommands } from '@getstrata/cli/scaffold';

import { renderModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderModule';

async function workspace(
	run: (root: string, command: (...args: string[]) => Promise<void>) => Promise<void>,
) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-view-generator-')));

	const cwd = process.cwd();

	try {
		process.chdir(root);
		const loader = scaffoldCommands['make:view'];

		expect(typeof loader).toBe('function');

		if (!loader) {
			throw new Error('make:view must be in the public scaffold registry.');
		}

		const command = await loader();

		await run(root, async (...args) => {
			await command(...args);
		});
	} finally {
		process.chdir(cwd);
		await rm(root, { recursive: true, force: true });
	}
}

test('make:view respects an API-only app before creating directories', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'src/config'), { recursive: true });
		await writeFile(join(root, 'src/app.ts'), 'export default { frontend: undefined };');
		await expect(command('reports/Summary')).rejects.toThrow('disabled views');
		expect(existsSync(join(root, 'resources'))).toBe(false);
	}));

test('make:view creates a real React page under resources/js/pages', () =>
	workspace(async (root, command) => {
		await command('reports/Summary');
		const source = await readFile(join(root, 'resources/js/pages/reports/summary.tsx'), 'utf8');

		expect(source).toContain('export default function Summary({ title }: { title: string })');
		expect(source).toContain('<h1>{title}</h1>');
		expect(() => new Bun.Transpiler({ loader: 'tsx' }).transformSync(source)).not.toThrow();
		expect(source).not.toContain('dangerouslySetInnerHTML');
		expect(existsSync(join(root, 'src'))).toBe(false);
	}));

test('make:view accepts .tsx, normalizes path segments and ignores legacy view roots', () =>
	workspace(async (root, command) => {
		await mkdir(join(root, 'views'));
		await mkdir(join(root, 'resources/views'), { recursive: true });
		await command('emails/welcome.tsx');
		await command('partials/_card');
		await command('errors/not-found');
		await expect(command('errors/404')).rejects.toThrow(
			'start the name with a letter. The framework shows errors/not-found,',
		);
		await command('invoices/monthly-summary');
		for (const name of [
			'emails/welcome',
			'partials/card',
			'errors/not-found',
			'invoices/monthly-summary',
		]) {
			expect(existsSync(join(root, 'resources/js/pages', `${name}.tsx`))).toBe(true);
		}

		expect(existsSync(join(root, 'views/emails'))).toBe(false);
		expect(existsSync(join(root, 'resources/views/emails'))).toBe(false);
	}));

test('make:view refuses duplicate output and keeps existing bytes', () =>
	workspace(async (root, command) => {
		await command('welcome');
		const path = join(root, 'resources/js/pages/welcome.tsx');

		await writeFile(path, '<p>Handwritten</p>');
		await expect(command('welcome.tsx')).rejects.toThrow(/already exists/i);
		expect(await readFile(path, 'utf8')).toBe('<p>Handwritten</p>');
	}));

for (const parent of [
	'resources',
	'resources/js',
	'resources/js/pages',
	'resources/js/pages/reports',
]) {
	test(`make:view refuses live and dangling output symlinks at ${parent}`, () =>
		workspace(async (root, command) => {
			await mkdir(join(root, 'outside'));
			const segments = parent.split('/');

			if (segments.length > 1) {
				await mkdir(join(root, ...segments.slice(0, -1)), { recursive: true });
			}

			await symlink(join(root, 'outside'), join(root, parent));
			await expect(command('reports/welcome')).rejects.toThrow(/symbolic link/i);
			expect(await readdir(join(root, 'outside'))).toEqual([]);
			await rm(join(root, 'outside'), { recursive: true });
			await expect(command('reports/welcome')).rejects.toThrow(/symbolic link/i);
			expect(existsSync(join(root, 'outside'))).toBe(false);
		}));
}

for (const name of [
	'../welcome',
	'/absolute',
	'a/../welcome',
	'a//welcome',
	'a\\b',
	'<script>',
	'foo.txt',
	'foo.tsx.ts',
	'foo.jsx',
	'.tsx',
]) {
	test(`make:view rejects unsafe name ${JSON.stringify(name)}`, () =>
		workspace(async (_root, command) => {
			await expect(command(name)).rejects.toThrow(/name|path/i);
		}));
}

test('make:view refuses unknown options', () =>
	workspace(async (root, command) => {
		await expect(command('welcome', '--force')).rejects.toThrow(/option/i);
		expect(existsSync(join(root, 'resources'))).toBe(false);
	}));

test('web modules render a typed index page and return it by component', () => {
	const { viewFiles, webFiles } = renderModuleScaffold({
		moduleSlug: 'invoice',
		moduleName: 'Invoice',
		moduleIdentifier: 'invoice',
		withWeb: true,
	});

	const source = viewFiles.get('index.tsx');

	expect(source).toBeDefined();
	expect(() => new Bun.Transpiler({ loader: 'tsx' }).transformSync(source ?? '')).not.toThrow();
	expect(source).toContain('toInvoiceResource');
	expect(source).not.toContain('dangerouslySetInnerHTML');
	expect(webFiles.get('http/controllers/InvoiceWebController.ts')).toMatch(/view\(\s*Index,/);
	expect(webFiles.get('webRoutes.ts')).toContain('[InvoiceWebController, "index"]');
});
