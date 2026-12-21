import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { makeControllerCommand } from '../../../packages/strata-cli/src/scaffold/makeController.ts';
import { renderModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderModule.ts';
import { renderRlsModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderRlsModule.ts';
import { ControllerActions } from '../../../packages/strata-starter/src/controllerActions.ts';

const directories: string[] = [];

async function directory(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), 'strata-controller-contract-'));

	directories.push(path);

	return path;
}

function publicImports(source: string): string {
	return source.replace(
		/from (["'])(@getstrata\/[^"']+)\1/g,
		(_match, _quote: string, specifier: string) =>
			`from ${JSON.stringify(import.meta.resolve(specifier))}`,
	);
}

afterEach(async () => {
	for (const path of directories.splice(0)) {
		await rm(path, { recursive: true, force: true });
	}
});

test('make:controller emits a detached zero-input arrow action without dummy construction', async () => {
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

	expect(source).toContain('readonly index: BusinessRouteHandler = () =>');
	expect(source).not.toContain('constructor(');
	expect(source).not.toContain('_request');
	await writeFile(path, publicImports(source));
	const { ReportController } = await import(path);

	const controller = new ReportController();

	const index = controller.index;

	expect(Object.hasOwn(controller, 'index')).toBe(true);
	expect(ReportController.prototype.index).toBeUndefined();
	expect(index.length).toBe(0);
	expect(await index().json()).toEqual({ message: 'ReportController' });
});

test('starter actions retain injected dependencies when detached or called with another receiver', async () => {
	const actions = new ControllerActions('GreetingController');

	actions.add('index', 'async (_request, _ports) => new Response(prefix)');
	actions.add(
		'show',
		'async (request, _ports) => new Response(prefix + new URL(request.url).pathname)',
	);
	const source = actions.render('  constructor(private readonly prefix: string) {}', ['prefix']);

	const path = join(await directory(), 'GreetingController.ts');

	await writeFile(path, new Bun.Transpiler({ loader: 'ts' }).transformSync(source));
	const { GreetingController } = await import(path);

	const first = new GreetingController('first');

	const second = new GreetingController('second');

	const index = first.index;

	const show = first.show;

	const request = new Request('http://example.test/widgets');

	expect(source).toContain('readonly index: BusinessRouteHandler = async () =>');
	expect(source).toContain('readonly show: BusinessRouteHandler = async (request) =>');
	expect(Object.hasOwn(first, 'show')).toBe(true);
	expect(GreetingController.prototype.show).toBeUndefined();
	expect(first.show).not.toBe(second.show);
	expect(await (await index()).text()).toBe('first');
	expect(await (await show.call(second, request)).text()).toBe('first/widgets');
	expect(await (await second.show(request)).text()).toBe('second/widgets');
});

test('resource controllers use scoped queries without retaining request state', async () => {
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
		expect(source).toContain('readonly index: BusinessRouteHandler = async (request) =>');
		expect(source).toContain('.query().paginate(');
		expect(source).not.toContain('database.model(');
		// Nothing request-scoped is retained by an application-lifetime controller.
		expect(source).not.toMatch(/private readonly (database|user|tenantId|binding)\b/);
		expect(source).not.toMatch(/^ {2}async (index|show|store|update|destroy)\(/m);
		expect(source).not.toMatch(/HttpKernel|routeModelBindingPorts|securedBindRouteModel/);
	}

	for (const source of [
		ordinary.files.get('http/controllers/TicketController.ts') ?? '',
		rls.files.get('http/controllers/TicketController.ts') ?? '',
	]) {
		for (const name of ['show', 'update', 'destroy']) {
			expect(source).toMatch(
				new RegExp(`readonly ${name} = (?:async )?\\(_?request: \\w+, record: \\w+\\)`),
			);
		}

		expect(source).not.toContain('authorize(');
	}

	for (const routes of [ordinary.files.get('routes.ts'), rls.files.get('routes.ts')]) {
		for (const name of ['index', 'store']) {
			expect(routes).toContain(`kernel.route(controller.${name}, {`);
		}

		for (const [action, name] of [
			['view', 'show'],
			['update', 'update'],
			['delete', 'destroy'],
		]) {
			expect(routes).toMatch(
				new RegExp(
					`kernel\\.bindModel\\("id", find, [^\\n]*recordPolicy\\(policies, "tickets", "${action}"\\)[^\\n]*controller\\.${name}`,
				),
			);
		}
	}

	const root = await directory();

	for (const [relative, content] of rls.files) {
		const path = join(root, relative);

		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, publicImports(content));
	}

	const { TicketController } = await import(join(root, 'http/controllers/TicketController.ts'));

	const controller = new TicketController();

	for (const action of ['index', 'show', 'store', 'update', 'destroy']) {
		expect(Object.hasOwn(controller, action)).toBe(true);
		expect(typeof controller[action]).toBe('function');
		expect(TicketController.prototype[action]).toBeUndefined();
	}

	const { createTicketRoutes } = await import(join(root, 'routes.ts'));

	const { Ticket } = await import(join(root, 'models/Ticket.ts'));

	const selected = { id: 17, name: 'Current workspace ticket', tenant_id: 3 };

	const record = { get: (field: keyof typeof selected) => selected[field] };

	// This class belongs to the disposable generated module. Observe the actual lookup receiver.
	expect(typeof Ticket.find).toBe('function');
	Object.defineProperty(Ticket, 'find', {
		configurable: true,
		value: async function (this: unknown, id: number) {
			expect(this).toBe(Ticket);

			return id === selected.id ? record : null;
		},
	});

	const request = Object.assign(new Request('http://example.test/backend/tickets/17'), {
		params: { id: '17' },
	});

	const routes = createTicketRoutes(
		{
			route: (handler: unknown) => handler,
			bindModel(
				name: string,
				find: (id: number) => Promise<typeof record | null>,
				policy: { resource: string; action: string },
				handler: unknown,
			) {
				expect(name).toBe('id');
				expect(policy.resource).toBe('tickets');

				return { find, handler, action: policy.action };
			},
		},
		'/backend',
	);

	const read = routes['/backend/tickets/:id'].GET;

	const show = read.handler;

	expect(read.action).toBe('view');

	try {
		expect(await read.find(17)).toBe(record);
		expect(await read.find(18)).toBeNull();
	} finally {
		Reflect.deleteProperty(Ticket, 'find');
	}

	const response = show(request, record);

	expect(response.headers.get('cache-control')).toBe('private, no-store');
	expect(await response.json()).toEqual({ id: 17, name: selected.name });
});
