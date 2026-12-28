import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { ColumnDescription } from '#cli/databaseInspection';
import type { ModelSource } from '#cli/modelFiles';
import { columnSpec } from '#cli/modelSchema';
import { factoryValue, requestRules, testValue } from '#cli/scaffold/renderFields';
import { addedChecklist } from '#cli/syncChecklist';

const column = (
	name: string,
	base: string,
	more: Partial<ColumnDescription> = {},
): ColumnDescription => ({ name, base, type: base, nullable: false, enumerated: false, ...more });

test('the checklist renders each kind of column', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-checklist-'));

	try {
		for (const file of ['requests/StoreGadgetRequest.ts', 'resources/GadgetResource.ts']) {
			await mkdir(dirname(join(root, 'src/http', file)), { recursive: true });
			await writeFile(join(root, 'src/http', file), '');
		}

		await mkdir(join(root, 'src/db/factories'), { recursive: true });
		const factory = join(root, 'src/db/factories/GadgetFactory.ts');

		await writeFile(factory, '');
		const source = {
			className: 'Gadget',
			exportName: 'Gadget',
			file: join(root, 'src/models/Gadget.ts'),
		} as Omit<ModelSource, 'model'> as ModelSource;

		const text = addedChecklist(
			source,
			[
				column('code', 'character varying', { type: 'character varying(4)', unique: true }),
				column('price', 'numeric', { type: 'numeric(8,2)' }),
				column('size', 'bigint'),
				column('shop_id', 'integer', { references: 'shops' }),
				column('owner_id', 'integer', { references: 'owners', nullable: true }),
				column('total', 'integer', { generated: true }),
				column('raw', 'bytea', { nullable: true }),
				column('updated_at', 'timestamp with time zone'),
				column('bays', 'smallint'),
			],
			root,
		).join('\n');

		for (const line of [
			'code: [rule.required(), rule.string(), rule.maxLength(4)],',
			'price: [rule.required(), rule.decimal(0, 2), rule.pattern(/^[+-]?[0-9]{1,6}(?:[.]|$)/)],',
			'bays: [rule.required(), rule.integer({ minimum: -32_768, maximum: 32_767 })],',
			'src/http/resources/GadgetResource.ts, in the resource:',
			'total: { schema: { type: "integer" }',
			'These write rows and may need the new columns too: src/db/factories/GadgetFactory.ts',
		]) {
			expect(text).toContain(line);
		}

		// Computed by the database, so no write sets it; maintained columns are not listed.
		expect(text).not.toContain('"total",');
		expect(text).not.toContain('total: [');
		expect(text).not.toContain('updated_at');
		expect(text).toContain('Then run: bun fmt src/models/Gadget.ts ');
		expect(addedChecklist(source, [column('workspace_id', 'integer')], root)).toEqual([]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('the values and rules of a column the generators did not create', () => {
	// An enumerated type is the generators' own enum, down to a single label.
	const mood = columnSpec(column('c', 'mood', { base: 'mood', labels: ['sad', 'happy'] }));

	expect(testValue(mood)).toEqual({ create: '"sad"', update: '"happy"' });
	expect(requestRules(mood, false)).toEqual(['rule.required()', 'rule.enum(["sad", "happy"])']);
	expect(testValue(columnSpec(column('c', 'one', { base: 'one', labels: ['x'] }))).update).toBe(
		'"x"',
	);
	// A smallint column takes only what its 16 bits hold.
	const rank = columnSpec(column('c', 'smallint', { unique: true }));

	const sample = 'Math.floor(Math.random() * 32_000)';

	expect(factoryValue(rank, 'Gadget')).toBe(sample);
	expect(testValue(rank)).toEqual({ create: sample, update: sample });
	// A unique column shorter than a UUID takes the start of one.
	const code = column('c', 'character varying(8)', { base: 'character varying', unique: true });

	expect(factoryValue(columnSpec(code), 'Gadget')).toBe(
		'crypto.randomUUID().replaceAll("-", "").slice(0, 8)',
	);
	const numeric = (type: string, extra = {}) =>
		columnSpec(column('c', type, { base: 'numeric', ...extra }));

	expect(testValue(numeric('numeric(3,2)'))).toEqual({ create: '"9.99"', update: '"4.50"' });
	expect(testValue(numeric('numeric(2,2)')).create).toBe('"0.99"');
	expect(testValue(numeric('numeric(4,0)')).update).toBe('"24"');
	expect(testValue(numeric('numeric(4,1)', { unique: true })).create).toBe(
		'String(Math.floor(Math.random() * 1000)) + ".0"',
	);
	// More places than the digits that differ: the rest are zeros, as the column returns them.
	expect(testValue(numeric('numeric(12,12)', { unique: true })).create).toBe(
		'"0." + String(Math.floor(Math.random() * 1000000000)).padStart(9, "0") + "000"',
	);
});

test('an added account reference gets the member rule only where rows are isolated', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-checklist-'));

	try {
		const request = join(root, 'src/http/requests/StoreGadgetRequest.ts');

		await mkdir(dirname(request), { recursive: true });
		await writeFile(request, '');
		const source = {
			file: join(root, 'src/models/Gadget.ts'),
			className: 'Gadget',
		} as Omit<ModelSource, 'model'> as ModelSource;

		const added = [column('owner_id', 'integer', { references: 'users' })];

		const fresh = addedChecklist(source, added, root, { workspaces: true }).join('\n');

		expect(fresh).toContain('in the class body (import activeWorkspaceMember from');
		expect(fresh).toContain('return { owner_id: activeWorkspaceMember() };');
		expect(fresh).toContain('in the rules (import rule from');
		expect(addedChecklist(source, added, root).join('\n')).not.toContain('activeWorkspaceMember');

		// A request that already holds a member rule takes one more entry, and no second import.
		await writeFile(
			request,
			`import { activeWorkspaceMember } from "somewhere";
import {
  rule,
} from "#core/validation/rules";

class Request {
  protected override databaseRules() {
    return { user_id: activeWorkspaceMember() };
  }
}
`,
		);
		const merged = addedChecklist(source, added, root, { workspaces: true }).join('\n');

		expect(merged).toContain(
			'src/http/requests/StoreGadgetRequest.ts, in the object databaseRules() returns:\n    owner_id: activeWorkspaceMember(),',
		);
		expect(merged).not.toContain('class body');
		expect(merged).toContain('in the rules:\n');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('a decimal rule compiles and matches what the column holds, whatever its digits', () => {
	const rule = (type: string) => {
		const text = requestRules(columnSpec(column('c', type, { base: 'numeric' })), false).at(-1);

		const source = /^rule\.pattern\(\/(.*)\/\)$/.exec(text ?? '')?.[1];

		return new RegExp(source ?? '(');
	};

	for (const [type, fits, overflows] of [
		['numeric(2,2)', ['0.25', '.25', '-0.99', '0'], ['1.00', '10', '00.5']],
		['numeric(3,0)', ['0', '999', '-12'], ['1000']],
		['numeric(5,2)', ['1.25', '999.99'], ['1000.00', '.5']],
	] as const) {
		const pattern = rule(type);

		expect(fits.filter((value) => !pattern.test(value))).toEqual([]);
		expect(overflows.filter((value) => pattern.test(value))).toEqual([]);
	}

	const spec = columnSpec(column('c', 'numeric(2,2)', { base: 'numeric', unique: true }));

	expect(testValue(spec).create).toBe(
		'"0." + String(Math.floor(Math.random() * 100)).padStart(2, "0")',
	);
});

test('the account a row belongs to is exposed as output alone', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-checklist-'));

	try {
		for (const [file, content] of [
			['src/models/Gadget.ts', ''],
			['src/http/requests/StoreGadgetRequest.ts', ''],
			['src/http/controllers/GadgetController.ts', 'export class A { store() {} }'],
			['src/http/controllers/GadgetWebController.ts', 'export class B { async store() {} }'],
		] as const) {
			await mkdir(dirname(join(root, file)), { recursive: true });
			await writeFile(join(root, file), content);
		}

		await mkdir(join(root, 'src/http/resources'), { recursive: true });
		await writeFile(join(root, 'src/http/resources/GadgetResource.ts'), '');

		const source = {
			file: join(root, 'src/models/Gadget.ts'),
			className: 'Gadget',
		} as Omit<ModelSource, 'model'> as ModelSource;

		const lines = addedChecklist(
			source,
			[column('user_id', 'integer', { references: 'users' })],
			root,
			{ workspaces: true },
		).join('\n');

		expect(lines).toContain('user_id: { schema: { type: "integer" }');
		expect(lines).not.toContain('$fillable');
		expect(lines).not.toContain('activeWorkspaceMember');
		expect(lines).not.toContain('in the rules');

		expect(lines).toContain(
			'may need the new columns too: src/http/controllers/GadgetController.ts, src/http/controllers/GadgetWebController.ts',
		);

		// Without its foreign key the column names no account.
		const plain = addedChecklist(source, [column('user_id', 'integer')], root).join('\n');

		expect(plain).toContain('in static $fillable');
		// An ordinary column: the request sets it, so no controller is named.
		expect(plain).not.toContain('Controller');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('an added account column is changed with updateProfile, not exposed line by line', () => {
	const source = {
		file: '/app/src/models/User.ts',
		className: 'User',
	} as Omit<ModelSource, 'model'> as ModelSource;

	const computed = column('initials', 'text', { generated: true });

	const added = [column('bio', 'text', { nullable: true }), column('locale', 'text'), computed];

	expect(addedChecklist(source, added, '/app', { account: true })).toEqual([
		'  Change bio, locale with User.updateProfile(id, values).',
	]);
	expect(addedChecklist(source, [computed], '/app', { account: true })).toEqual([]);
});
