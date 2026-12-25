import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { columnSamples } from '../../../packages/strata-cli/src/columnSamples';
import type { ColumnDescription } from '../../../packages/strata-cli/src/databaseInspection';
import type { ModelSource } from '../../../packages/strata-cli/src/modelFiles';
import { requestRules, testValue } from '../../../packages/strata-cli/src/scaffold/renderFields';
import { addedChecklist, columnSpec } from '../../../packages/strata-cli/src/syncChecklist';

const column = (
	name: string,
	base: string,
	more: Partial<ColumnDescription> = {},
): ColumnDescription => ({ name, base, type: base, nullable: false, enumerated: false, ...more });

test('the checklist renders each kind of column into a module', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-checklist-'));

	try {
		const module = join(root, 'src/modules/gadget');

		for (const file of ['http/requests/StoreGadgetRequest.ts', 'resources.ts']) {
			await mkdir(dirname(join(module, file)), { recursive: true });
			await writeFile(join(module, file), '');
		}

		await mkdir(join(root, 'src/db/factories'), { recursive: true });
		const factory = join(root, 'src/db/factories/GadgetFactory.ts');

		await writeFile(factory, 'type GadgetRecord = Omit<A, "id"> & {\n  id?: number;\n};\n\n');
		const source = {
			className: 'Gadget',
			exportName: 'Gadget',
			file: join(module, 'models/Gadget.ts'),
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
			],
			root,
		).join('\n');

		for (const line of [
			'code: [rule.required(), rule.string(), rule.maxLength(4)],',
			'price: [rule.required(), rule.decimal(0, 2), rule.pattern(/^[+-]?[0-9]{1,6}(?:[.]|$)/)],',
			'src/db/factories/GadgetFactory.ts, in the definition:',
			'shop_id: 1, // TODO: the key of a shops record',
			'owner_id: null,',
			'size: "1",',
			'raw: null,',
			'src/modules/gadget/resources.ts, in the resource:',
			'total: { schema: { type: "integer" }',
			'src/db/factories/GadgetFactory.ts, in place of type GadgetRecord:\n    type GadgetRecord = Omit<Omit<A, "id"> & { id?: number; }, "total">;',
		]) {
			expect(text).toContain(line);
		}

		// Computed by the database, so no write sets it; maintained columns are not listed.
		expect(text).not.toContain('total: 1,');
		expect(text).not.toContain('updated_at');
		expect(text).toContain('Then run: bun fmt src/modules/gadget/models/Gadget.ts ');
		expect(addedChecklist(source, [column('tenant_id', 'integer')], root)).toEqual([]);
		// Reshaped by hand: say what to do without guessing the line.
		await writeFile(factory, '');
		expect(
			addedChecklist(source, [column('total', 'integer', { generated: true })], root).join('\n'),
		).toContain('leave the computed column(s) "total" out of the record type.');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('sample values and rules suit the column they are for', () => {
	const at = (type: string, base: string, extra = {}) => {
		const described = column('c', type, { base, ...extra });

		return columnSamples(described, columnSpec(described));
	};

	expect(at('character(3)', 'character')).toEqual({
		factory: '"AAA"',
		create: '"AAA"',
		update: '"BBB"',
	});
	expect(at('character varying(2)', 'character varying').create).toBe('"Ex"');
	expect(at('character varying(8)', 'character varying', { unique: true }).create).toBe(
		'crypto.randomUUID().replaceAll("-", "").slice(0, 8)',
	);
	expect(
		at('character varying(5)', 'character varying', { unique: true, labels: ['web'] }),
	).toEqual({});
	// An enumerated type is the generators' own enum, down to a single label.
	const mood = columnSpec(column('c', 'mood', { base: 'mood', labels: ['sad', 'happy'] }));

	expect(testValue(mood)).toEqual({ create: '"sad"', update: '"happy"' });
	expect(requestRules(mood, false)).toEqual(['rule.required()', 'rule.enum(["sad", "happy"])']);
	expect(testValue(columnSpec(column('c', 'one', { base: 'one', labels: ['x'] }))).update).toBe(
		'"x"',
	);
	expect(at('smallint', 'smallint', { unique: true })).toMatchObject({
		factory: 'Math.floor(Math.random() * 30_000)',
		rules: ['rule.integer({ minimum: -32_768, maximum: 32_767 })'],
	});
	const numeric = (type: string, extra = {}) =>
		columnSpec(column('c', type, { base: 'numeric', ...extra }));

	expect(testValue(numeric('numeric(3,2)'))).toEqual({ create: '"9.99"', update: '"4.50"' });
	expect(testValue(numeric('numeric(2,2)')).create).toBe('"0.99"');
	expect(testValue(numeric('numeric(4,0)')).update).toBe('"24"');
	expect(at('time without time zone', 'time without time zone').create).toBe('"03:04:05"');
	expect(at('point', 'point').create).toBe('"TODO: a valid point value"');
	expect(at('text', 'text')).toEqual({});
	// The generators' own values already fit these.
	for (const unconstrained of [
		at('character varying(255)', 'character varying'),
		at('character varying(255)', 'character varying', { unique: true }),
	]) {
		expect(unconstrained).toEqual({});
	}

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

		const fresh = addedChecklist(source, added, root, true).join('\n');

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
} from "@getstrata/core/validation/rules";

class Request {
  protected override databaseRules() {
    return { user_id: activeWorkspaceMember() };
  }
}
`,
		);
		const merged = addedChecklist(source, added, root, true).join('\n');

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
			true,
		).join('\n');

		expect(lines).toContain('user_id: { schema: { type: "integer" }');
		expect(lines).not.toContain('$fillable');
		expect(lines).not.toContain('activeWorkspaceMember');
		expect(lines).not.toContain('in the rules');

		for (const file of ['GadgetController', 'GadgetWebController']) {
			expect(lines).toContain(
				`src/http/controllers/${file}.ts, in store, which takes user beside input, in the second argument of create():\n    user_id: Number(user.id),`,
			);
		}

		// An index alone has nothing to set.
		await writeFile(join(root, 'src/http/controllers/GadgetWebController.ts'), 'index() {}');
		const nullable = addedChecklist(
			source,
			[column('user_id', 'integer', { references: 'users', nullable: true })],
			root,
		).join('\n');

		expect(nullable).toContain('user_id: Number(user.id),');
		expect(nullable).not.toContain('GadgetWebController');

		// Without its foreign key the column names no account.
		const plain = addedChecklist(source, [column('user_id', 'integer')], root).join('\n');

		expect(plain).toContain('in static $fillable');
		expect(plain).not.toContain('user.id');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
