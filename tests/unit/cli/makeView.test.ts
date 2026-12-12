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
import { renderCliRegisterTs } from '../../../packages/strata-starter/src/renderCli';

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
		await writeFile(join(root, 'src/config/app.ts'), 'export default { views: false };');
		await expect(command('reports/Summary')).rejects.toThrow('disabled views');
		expect(existsSync(join(root, 'resources'))).toBe(false);
	}));

test('make:view creates a real React page under resources/js/Pages', () =>
	workspace(async (root, command) => {
		await command('reports/Summary');
		const source = await readFile(join(root, 'resources/js/Pages/Reports/Summary.tsx'), 'utf8');

		expect(source).toContain('export default function Page');
		expect(source).toContain('data: Record<string, unknown>');
		expect(source).toContain('<h1>{title}</h1>');
		expect(source).toContain('<p>{message}</p>');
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
		await command('errors/404');
		await command('invoices/monthly-summary');
		for (const name of [
			'Emails/Welcome',
			'Partials/Card',
			'Errors/404',
			'Invoices/MonthlySummary',
		]) {
			expect(existsSync(join(root, 'resources/js/Pages', `${name}.tsx`))).toBe(true);
		}

		expect(existsSync(join(root, 'views/Emails'))).toBe(false);
		expect(existsSync(join(root, 'resources/views/Emails'))).toBe(false);
	}));

test('make:view refuses duplicate output and keeps existing bytes', () =>
	workspace(async (root, command) => {
		await command('welcome');
		const path = join(root, 'resources/js/Pages/Welcome.tsx');

		await writeFile(path, '<p>Handwritten</p>');
		await expect(command('welcome.tsx')).rejects.toThrow(/already exists/i);
		expect(await readFile(path, 'utf8')).toBe('<p>Handwritten</p>');
	}));

for (const parent of [
	'resources',
	'resources/js',
	'resources/js/Pages',
	'resources/js/Pages/Reports',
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
	'foo.eta',
	'.tsx',
]) {
	test(`make:view rejects unsafe name ${JSON.stringify(name)}`, () =>
		workspace(async (_root, command) => {
			await expect(command(name)).rejects.toThrow(/name|path/i);
		}));
}

test('make:view refuses unknown options and documents its limited scope', () =>
	workspace(async (root, command) => {
		await expect(command('welcome', '--force')).rejects.toThrow(/option/i);
		const previous = console.log,
			logs: string[] = [];

		try {
			console.log = (...args: unknown[]) => {
				logs.push(args.join(' '));
			};
			await command('--help');
		} finally {
			console.log = previous;
		}
		expect(logs.join('\n')).toContain('resources/js/Pages');
		expect(logs.join('\n')).toContain('routes');
		expect(existsSync(join(root, 'views'))).toBe(false);
		expect(existsSync(join(root, 'resources'))).toBe(false);
	}));

test('generated registries delegate built-in view command registration to the package', () => {
	expect(renderCliRegisterTs()).not.toContain('"make:view"');
});

test('web modules render an extensionless namespaced React index page', () => {
	const { viewFiles, webFiles } = renderModuleScaffold({
		moduleSlug: 'invoice',
		moduleName: 'Invoice',
		moduleIdentifier: 'invoice',
		withWeb: true,
	});

	const source = viewFiles.get('Index.tsx');

	expect(source).toBeDefined();
	expect(() => new Bun.Transpiler({ loader: 'tsx' }).transformSync(source ?? '')).not.toThrow();
	expect(source).toContain('<li key={index}>{name}</li>');
	expect(source).not.toContain('dangerouslySetInnerHTML');
	expect(webFiles.get('http/controllers/InvoiceWebController.ts')).toContain(
		'this.views.render("index"',
	);
	expect(webFiles.get('webRoutes.ts')).toContain('.namespace("invoices")');
});
