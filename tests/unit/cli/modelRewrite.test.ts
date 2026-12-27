import { describe, expect, test } from 'bun:test';

import { rewriteFields, UnsupportedFields } from '#cli/modelRewrite';
import { columnFieldType, compareColumns, driftLines, type ModelShape } from '#cli/modelSchema';
import { tokenize } from '#cli/sourceText';

const column = (name: string, base: string, nullable = false, enumerated = false) => ({
	name,
	type: base,
	base,
	nullable,
	enumerated,
});

const shape = (fields: ModelShape['fields']): ModelShape => ({
	name: 'Note',
	table: 'notes',
	primaryKey: 'id',
	fields,
});

const source = (
	fields: string,
) => `import { defineModel, field } from "#core/database/modelAuthoring";

// defineModel({ table: "notes", fields: { commented: field.string() } })
const pattern = /defineModel\\(\\{[}]/;
const half = (1 / 2) / 1;

export class Note extends defineModel({
  table: "notes",
  defaultOrderBy: { column: "id", direction: "ASC" },
  fields: ${fields},
}) {
  static $fillable = ["title"] as const;
}
`;

function rewrite(
	fields: string,
	columns: ReturnType<typeof column>[],
	declared: ModelShape['fields'],
) {
	const text = source(fields);

	return rewriteFields(text, 'notes', 'id', compareColumns(shape(declared), columns));
}

const id = { name: 'id', type: 'number', nullable: false } as const;

const title = { name: 'title', type: 'string', nullable: false } as const;

test('a view keeps the declared nullability, which PostgreSQL does not record', () => {
	const drift = compareColumns(
		shape([id, { name: 'title', type: 'string', nullable: false }]),
		[column('id', 'integer', true), column('title', 'integer', true), column('n', 'text', true)],
		{ view: true },
	);

	expect(drift.map(({ problem, field, expected }) => [problem, field, expected?.nullable])).toEqual(
		[
			['type', 'title', false],
			['missing-field', 'n', true],
		],
	);
});

describe('column types', () => {
	test('each PostgreSQL type maps to the field that reads what the driver returns', () => {
		const expected = {
			smallint: 'number',
			integer: 'number',
			'double precision': 'number',
			bigint: 'string',
			numeric: 'string',
			uuid: 'string',
			boolean: 'boolean',
			date: 'date',
			'timestamp with time zone': 'timestamp',
			jsonb: 'json',
			bytea: 'binary',
			point: undefined,
			'integer[]': undefined,
			money: undefined,
		};

		for (const [base, type] of Object.entries(expected)) {
			expect([base, columnFieldType(column('x', base))]).toEqual([base, type]);
		}

		expect(columnFieldType(column('mood', 'mood', false, true))).toBe('string');
	});

	test('a cast column and table metadata are compared by name only', () => {
		expect(
			compareColumns(shape([{ name: 'flag', type: 'boolean', nullable: false, cast: 'boolean' }]), [
				column('flag', 'integer'),
			]),
		).toEqual([]);
		expect(compareColumns(shape([{ name: 'flag' }]), [column('flag', 'integer', true)])).toEqual(
			[],
		);
		// Nothing can declare this column, so it is not drift.
		expect(compareColumns(shape([]), [column('shape', 'point')])).toEqual([]);
	});

	test('a model whose table is missing is not told to sync', () => {
		expect(
			driftLines([
				{
					model: 'Note',
					table: 'notes',
					problem: 'missing-table',
					message: 'table notes does not exist',
				},
			]),
		).toEqual(['Note: table notes does not exist']);
	});
});

describe('rewriting the fields block', () => {
	test('keeps every other byte, comments and type arguments included', () => {
		const fields = `{
    id: field.number(),
    /* the title */
    title: field.string(), // shown in lists
    "Old Name": field.nullable(field.string()),
    meta: field.json<{ a: string; b: number }>(),
    seen: field.timestamp().nullable(),
  }`;

		const result = rewrite(
			fields,
			[
				column('id', 'integer'),
				column('title', 'text', true),
				column('meta', 'jsonb', true),
				column('seen', 'timestamp with time zone'),
				column('Added', 'integer'),
				column('Weird Name', 'integer'),
			],
			[
				id,
				title,
				{ name: 'Old Name', type: 'string', nullable: true },
				{ name: 'meta', type: 'json', nullable: false },
				{ name: 'seen', type: 'timestamp', nullable: true },
			],
		);

		expect(result.source).toBe(
			source(`{
    id: field.number(),
    /* the title */
    title: field.nullable(field.string()), // shown in lists
    meta: field.nullable(field.json<{ a: string; b: number }>()),
    seen: field.timestamp(),
    Added: field.number(),
  }`),
		);
		expect(result.before).toBe(fields);
	});

	test('fills a multi-line block that holds nothing', () => {
		const result = rewrite('{\n  }', [column('id', 'integer'), column('n', 'text')], []);

		expect(result.after).toBe('{\n    id: field.number(),\n    n: field.string(),\n  }');
		// Every entry replaced at once.
		const replaced = rewrite(
			'{\n    old: field.string(),\n  }',
			[column('n', 'text')],
			[{ name: 'old', type: 'string', nullable: false }],
		);

		expect(replaced.after).toBe('{\n    n: field.string(),\n  }');
	});

	test('keeps CRLF line endings', () => {
		const text = source(
			'{\n    id: field.number(), // key\n    gone: field.string(),\n  }',
		).replaceAll('\n', '\r\n');

		const result = rewriteFields(
			text,
			'notes',
			'id',
			compareColumns(shape([id, { name: 'gone', type: 'string', nullable: false }]), [
				column('id', 'integer'),
				column('n', 'text'),
			]),
		);

		expect(result.source.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
		expect(result.source).toContain('// key\r\n    n: field.string(),\r\n  }');
	});

	test('reports the comment lines a removed field leaves behind', () => {
		const result = rewrite(
			'{\n    id: field.number(),\n    // Kept for imports.\n    /* see the importer */\n    title: field.string(),\n  }',
			[column('id', 'integer')],
			[id, title],
		);

		expect(result.comments).toEqual([
			{ field: 'title', text: '// Kept for imports.' },
			{ field: 'title', text: '/* see the importer */' },
		]);
		expect(result.after).toContain('// Kept for imports.');
	});

	test('refuses a rewrite that would change nothing', () => {
		expect(() => rewriteFields(source('{ id: field.number() }'), 'notes', 'id', [])).toThrow(
			'nothing in its fields object could be changed',
		);
	});

	test('edits a block written on one line', () => {
		const result = rewrite(
			'{ id: field.number(), title: field.string(), gone: field.string() }',
			[column('id', 'bigint'), column('extra', 'boolean')],
			[id, title, { name: 'gone', type: 'string', nullable: false }],
		);

		expect(result.after).toBe('{ id: field.string(), extra: field.boolean() }');
	});

	test('adds after a last entry without a trailing comma, and removes one', () => {
		const added = rewrite(
			'{\n    id: field.number()\n  }',
			[column('id', 'integer'), column('extra', 'text')],
			[id],
		);

		expect(added.after).toBe('{\n    id: field.number(),\n    extra: field.string(),\n  }');
		const inline = rewrite(
			'{ id: field.number() }',
			[column('id', 'integer'), column('n', 'text')],
			[id],
		);

		expect(inline.after).toBe('{ id: field.number(), n: field.string() }');
		const removed = rewrite(
			'{ id: field.number(), title: field.string() }',
			[column('id', 'integer')],
			[id, title],
		);

		expect(removed.after).toBe('{ id: field.number() }');
	});

	test('refuses to remove from a line two entries share, or a commented one-line block', () => {
		const columns = [column('id', 'integer')];

		expect(() =>
			rewrite('{\n    id: field.number(), title: field.string(),\n  }', columns, [id, title]),
		).toThrow('does not have a line to itself');
		expect(() =>
			rewrite('{ id: field.number(), /* kept */ title: field.string() }', columns, [id, title]),
		).toThrow('holds a comment');
	});

	for (const [kind, fields] of Object.entries({
		spread: '{ id: field.number(), ...timestamps }',
		'computed key': '{ id: field.number(), [key]: field.string() }',
		'helper call': '{ id: field.number(), title: text() }',
		'shared value': '{ id: field.number(), title }',
		'conditional value': '{ id: field.number(), title: on ? field.string() : field.number() }',
		'helper argument': '{ id: field.number(), title: field.nullable(text()) }',
	})) {
		test(`refuses a ${kind}`, () => {
			expect(() => rewrite(fields, [column('id', 'integer')], [id])).toThrow(UnsupportedFields);
		});
	}

	test('refuses a block it cannot find, a lost key and a field written elsewhere', () => {
		for (const text of [
			'export const Note = make("notes");',
			source('shared'),
			`${source('{ id: field.number() }')}\n${source('{ id: field.number() }')}`,
		]) {
			expect(() => rewriteFields(text, 'notes', 'id', [])).toThrow('exactly one defineModel');
		}

		expect(() => rewrite('{ id: field.number() }', [], [id])).toThrow('no primary key column id');
		expect(() => rewrite('{ id: field.number() }', [column('id', 'integer')], [id, title])).toThrow(
			'field title is not written',
		);
		expect(() =>
			rewriteFields('defineModel({ table: "notes", fields: {', 'notes', 'id', []),
		).toThrow('unbalanced');
	});

	test('tokens skip comments and keep strings and regular expressions whole', () => {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder is the input.
		const input = 'a("}", /[}]/) // }\n/* { */ b / 2 `${x}`';

		expect(tokenize(input).map((token) => token.text)).toEqual([
			'a',
			'(',
			'"}"',
			',',
			'/[}]/',
			')',
			'b',
			'/',
			'2',
			input.slice(input.indexOf('`')),
		]);
	});
});

test('a type name cannot drive the terminal from a drift message', () => {
	const drift = compareColumns(shape([id, title]), [
		column('id', 'integer'),
		{ ...column('title', 'integer'), type: 'a\u001b[2J\u009b' },
	]);

	expect(driftLines(drift)[0]).toContain('the column is a\\u001b[2J\\u009b (');
});

test('a column the model leaves to the database is not reported as missing from it', () => {
	const columns = [
		{ name: 'id', base: 'integer', type: 'integer', nullable: false },
		{ name: 'owner_tenant_id', base: 'integer', type: 'integer', nullable: false },
	] as never;

	const declared = shape([{ name: 'id', type: 'number', nullable: false }]);

	expect(compareColumns(declared, columns).map(({ problem }) => problem)).toEqual([
		'missing-field',
	]);
	expect(compareColumns({ ...declared, databaseColumns: ['owner_tenant_id'] }, columns)).toEqual(
		[],
	);
});

test('an encrypted field keeps its helper when the column changes nullability', () => {
	for (const [declared, nullable, written] of [
		[
			'encrypted({ lookup: "title_lookup" })',
			true,
			'encrypted({ lookup: "title_lookup" }).nullable()',
		],
		['encrypted().nullable()', false, 'encrypted()'],
	] as const) {
		const rewritten = rewrite(
			`{ id: field.number(), title: ${declared} }`,
			[column('id', 'integer'), column('title', 'text', nullable)],
			[id, { name: 'title', type: 'string', nullable: !nullable }],
		);

		expect(JSON.stringify(rewritten)).toContain(JSON.stringify(`title: ${written}`).slice(1, -1));
	}
});
