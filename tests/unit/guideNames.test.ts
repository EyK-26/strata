/** Guides name only what an application can import: nothing exported behind the framework alone. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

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
	transformWrite: 'a hook of a model definition',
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
