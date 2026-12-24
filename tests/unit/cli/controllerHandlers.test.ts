import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeControllerCommand } from '../../../packages/strata-cli/src/scaffold/makeController.ts';
import { renderModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderModule.ts';
import { renderRlsModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderRlsModule.ts';

const directories: string[] = [];

async function directory(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), 'strata-controller-contract-'));

	directories.push(path);

	return path;
}

afterEach(async () => {
	for (const path of directories.splice(0)) {
		await rm(path, { recursive: true, force: true });
	}
});

test('make:controller emits a controller whose action returns plain data', async () => {
	const root = await directory();

	const previous = process.cwd();

	try {
		process.chdir(root);
		await makeControllerCommand('Widgets/Report');
	} finally {
		process.chdir(previous);
	}

	const path = join(root, 'src/http/controllers/Widgets/ReportController.ts');

	const source = await readFile(path, 'utf8');

	expect(source).not.toContain('constructor(');
	const { ReportController } = await import(path);

	expect(new ReportController().index()).toEqual({ message: 'ReportController' });
});

test('module controllers take the context and leave access to the declarations', () => {
	const names = { moduleSlug: 'ticket', moduleName: 'Ticket', moduleIdentifier: 'ticket' };

	const ordinary = renderModuleScaffold({ ...names, withWeb: true });

	const rls = renderRlsModuleScaffold(names, '0002_tickets');

	for (const source of [
		ordinary.files.get('http/controllers/TicketController.ts'),
		ordinary.webFiles.get('http/controllers/TicketWebController.ts'),
		rls.files.get('http/controllers/TicketController.ts'),
	]) {
		expect(source).toBeDefined();
		expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source ?? '')).not.toThrow();
		expect(source).toContain('.query().paginate(page)');
		// Nothing request-scoped is retained by an application-lifetime controller.
		expect(source).not.toMatch(/private readonly (database|user|tenantId|binding)\b/);
		expect(source).not.toMatch(/authorize|HttpKernel|securedBindRouteModel/);
	}

	for (const files of [ordinary.files, rls.files]) {
		const routes = files.get('routes.ts') ?? '';

		expect(routes).toContain('resource("/tickets", TicketController, {');
		expect(routes).toContain('model: Ticket,');
		// Token abilities are derived from the resource, as in make:resource.
		expect(routes).not.toContain('ability:');
	}

	// A tenant's records are not stored for later requests.
	expect(ordinary.files.get('routes.ts')).toContain('cache: { tags: ["tickets"] }');
	expect(rls.files.get('routes.ts')).not.toContain('cache:');
});
