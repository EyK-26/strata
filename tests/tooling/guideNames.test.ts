/** Guides name only what an application can import: nothing exported behind the framework alone. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { servicesOver } from '#bootstrap/moduleServices';
import { toHttpError } from '#core/errors/http';

import * as errors from '../../packages/strata-framework/src/errors';
import * as published from '../../packages/strata-framework/src/services';

const root = join(import.meta.dir, '../..');

/** Names a guide may use although the framework package does not export them, and why. */
const ALLOWED: Readonly<Record<string, string>> = {
	Seeder: 'a class suffix a generator keeps',
	UnexpectedResponseError: 'the generated client, imported from the application’s own file',
	after: 'a validation rule or a column type',
	apiTokenScheme: 'a key of the auth configuration',
	array: 'a validation rule or a column type',
	assertPage: 'a method of a test response',
	before: 'a validation rule or a column type',
	belongsTo: 'a relation method of a model',
	belongsToMany: 'a relation method of a model',
	createClient: 'the generated client, imported from the application’s own file',
	default: 'a validation rule or a column type',
	different: 'a validation rule or a column type',
	distinct: 'a validation rule or a column type',
	fields: 'a validation rule or a column type',
	hasMany: 'a relation method of a model',
	hasManyThrough: 'a relation method of a model',
	hasOne: 'a relation method of a model',
	multipleOf: 'a validation rule or a column type',
	morphMany: 'a relation method of a model',
	morphOne: 'a relation method of a model',
	morphTo: 'a relation method of a model',
	prohibitedIf: 'a validation rule or a column type',
	requiredIf: 'a validation rule or a column type',
	requiredUnless: 'a validation rule or a column type',
	requiredWith: 'a validation rule or a column type',
	same: 'a validation rule or a column type',
	text: 'a validation rule or a column type',
};

async function exportedNames(directory: string): Promise<Set<string>> {
	const names = new Set<string>();

	for await (const file of new Bun.Glob('**/*.{ts,tsx}').scan(join(root, directory))) {
		const source = await Bun.file(join(root, directory, file)).text();

		for (const [, name] of source.matchAll(
			/^export (?:abstract |async |declare )*(?:function|class|const|interface|type|enum) (\w+)/gm,
		)) {
			names.add(name ?? '');
		}

		for (const [, list] of source.matchAll(/^export (?:type )?\{([^}]*)\}/gm)) {
			for (const entry of (list ?? '').split(',')) {
				const name = entry.trim().split(/\s+/).at(-1);

				if (name) {
					names.add(name);
				}
			}
		}
	}

	return names;
}

test('no guide names an export of core or bootstrap that the framework package lacks', async () => {
	const published = await exportedNames('packages/strata-framework/src');

	const behind = new Set([
		...(await exportedNames('src/core')),
		...(await exportedNames('src/bootstrap')),
	]);

	const found: string[] = [];

	const guides = ['README.md', ...new Bun.Glob('docs/*.md').scanSync(root)];

	for (const guide of guides.filter((path) => !path.endsWith('api-reference.md'))) {
		const text = await Bun.file(join(root, guide)).text();

		const fence = /^[ \t]*(`{3,})[\s\S]*?^[ \t]*\1/gm;

		// A name a sample declares is the guide's own.
		const own = new Set(
			[...text.matchAll(/^\s*(?:export )?(?:const|let|class|function) (\w+)/gm)].map(
				([, name]) => name,
			),
		);

		const names = [
			// The leading identifier of a code span: `name(...)`, `new Name(`, `await Name.run(`, `Name#member`.
			...text.replace(fence, '').matchAll(/`(?:await )?(?:new )?([A-Za-z_]\w*)(?=[`(<.#])/g),
			// In a sample: what is constructed, or a class or constant that is used.
			...(text.match(fence) ?? []).flatMap((sample) => [
				...sample.matchAll(/(?<![.\w'"])(?:new )?([A-Z]\w*)(?=[(.<#])/g),
				...sample.matchAll(/^\s*import (?:type )?\{([^}]*)\} from '@getstrata/gm),
			]),
		].flatMap(([, list = '']) => list.split(',').map((name) => name.replace('type ', '').trim()));

		for (const name of names) {
			if (behind.has(name) && !published.has(name) && !own.has(name) && !(name in ALLOWED)) {
				found.push(`${guide}: ${name}`);
			}
		}
	}

	expect([...new Set(found)].sort()).toEqual([]);
});

/** The names in the first two columns of the table under `heading`, without their backticks. */
async function table(guide: string, heading: string): Promise<string[][]> {
	const text = await Bun.file(join(root, 'docs', guide)).text();

	const [, section = ''] = text.split(`\n${heading}\n`);

	const [rows = ''] = /(?:^\|.*\n)+/m.exec(section) ?? [];

	return rows
		.trim()
		.split('\n')
		.slice(2)
		.map((row) =>
			row
				.split('|')
				.slice(1)
				.map((cell) =>
					cell
						.trim()
						.replaceAll('`', '')
						.replace(/^\[(.*)\]\(.*\)$/, '$1'),
				),
		);
}

test('the table of services names every member of services and every published token', async () => {
	const rows = await table('application.md', '## Services');

	const members = Object.keys(servicesOver(() => undefined as never)).filter(
		(name) => name !== 'resolve',
	);

	const tokens = Object.keys(published).filter((name) => name.endsWith('_TOKEN'));

	expect(rows.flatMap(([member]) => member || []).sort()).toEqual(members.sort());
	expect(rows.flatMap(([, token]) => token?.match(/^\w+/) ?? []).sort()).toEqual(tokens.sort());
});

test('the table of errors gives the answer of every published one', async () => {
	const { HttpError: _any, PersistenceError: _database, ...answered } = errors;

	const expected = Object.entries(answered).map(([name, ErrorClass]) => {
		const { status, code } = toHttpError(new ErrorClass()) ?? {};

		return `${name} ${status} ${code}`;
	});

	const rows = await table('responses.md', '## Errors');

	expect(
		rows
			.flatMap(([names = '', status, code]) =>
				names.split(', ').map((name) => `${name} ${status} ${code}`),
			)
			.sort(),
	).toEqual(expected.sort());
});
