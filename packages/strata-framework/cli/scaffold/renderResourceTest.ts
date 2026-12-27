import type { FieldSpec } from './fields.ts';
import type { Audience } from './makePolicy';
import type { ParentFixture } from './relations.ts';
import { isRequestField, testValue } from './renderFields.ts';

interface ResourceTestOptions {
	readonly fields: readonly FieldSpec[];
	/** Records the belongsTo fields reference, by column. */
	readonly parents: readonly (readonly [string, ParentFixture])[];
	/** The quoted import specifier, relative to the test file, of an application source file. */
	readonly specifier: (file: string) => string;
	/** What the names of the resource routes start with, such as "api.projects". */
	readonly routes: string;
	readonly table: string;
	/** The model and its quoted import specifier. */
	readonly model: { readonly name: string; readonly from: string; readonly isDefault?: boolean };
	readonly rls: boolean;
	/** Whom the generated policy lets act. */
	readonly allow?: Audience;
	/** The resource is nested under one record of the parent the route names. */
	readonly nested?: { readonly column: string; readonly param: string };
	/** The pages `--web` adds. */
	readonly web?: WebPages;
}

interface WebPages {
	/** A page a signed-in administrator opens: its route or path, component and data. */
	readonly page: {
		readonly target: string;
		readonly component: { readonly name: string; readonly from: string };
		readonly props: string;
	};
	/** The form that page posts, when every field a record needs can be typed into it. */
	readonly form?: {
		readonly store: string;
		/** Where a stored, updated or deleted record and a refused post lead. */
		readonly redirect: string;
		readonly back: string;
		/** The route names of the list, the edit page, its form and the delete form. */
		readonly index: string;
		readonly edit: string;
		readonly update: string;
		readonly destroy: string;
		/** The route names of the API list and record, which tell what the forms wrote. */
		readonly list: string;
		readonly show: string;
	};
}

/** One character more than the generated request accepts. */
const tooLong = (spec: FieldSpec) => `"x".repeat(${(spec.length ?? 255) + 1})`;

/** The test of the pages: a record is typed in, listed, edited and deleted. */
function renderWebTest(
	{ page, form }: WebPages,
	options: {
		readonly table: string;
		readonly setUp: string;
		/** The route name of the API that stores a record. */
		readonly store: string;
		/** The variable holding what the edit form types. */
		readonly edits: string;
		/** What the form posts to be refused; none when it accepts whatever it is sent. */
		readonly refused: string | undefined;
		/** The statements that sign in the client. */
		readonly writer: string;
		/** The function that returns a client the policy allows. */
		readonly actor: string;
		/** The entries of a request that names another account, and of what it gets instead. */
		readonly claim: string | undefined;
		readonly owned: string | undefined;
	},
) {
	const shown = `  (await client.get("${page.target}")).assertOk().assertPage(${page.component.name}, ${page.props});`;

	// A page without a form lists what is stored.
	if (!form) {
		return `
test("the page lists the records", async () => {
${options.setUp}  const client = await ${options.actor}();

${shown}
  const created = (await client.post("${options.store}", values)).assertCreated();

  (await client.get("${page.target}")).assertOk().assertPage(${page.component.name}, { records: [created.json] });
});
`;
	}

	return `
test("a record is created, listed, edited and deleted in the pages", async () => {
${options.setUp}${options.writer}

${shown}${
		options.refused === undefined
			? ''
			: `
  // A refused post goes back to the form.
  (await client.post("${form.store}", ${options.refused})).assertRedirect("${form.back}");`
	}
  (await client.post("${form.store}", formData(${overriding('values', [options.claim])}))).assertRedirect("${form.redirect}");
  await app.assertDatabaseCount("${options.table}", 1);

  const { id } = (await client.get("${form.list}")).assertOk().json.data[0];

  (await client.get("${form.index}")).assertOk().assertSee(\`href="${form.redirect}/\${id}/edit"\`);
  (await client.get(["${form.edit}", { id }])).assertOk().assertSee("<form");
  (await client.patch(["${form.update}", { id }], formData(${overriding(options.edits, [options.claim])}))).assertRedirect("${form.redirect}");
  (await client.get(["${form.show}", { id }])).assertOk().assertJson(${overriding(options.edits, [options.owned])});
  (await client.delete(["${form.destroy}", { id }])).assertRedirect("${form.redirect}");
  await app.assertDatabaseCount("${options.table}", 0);
});
`;
}

/** As a browser posts a form: an unticked box and an empty choice send nothing. */
const FORM_DATA = `const formData = (values: Record<string, unknown>) =>
  new URLSearchParams(
    Object.entries(values).flatMap(([name, value]): [string, string][] =>
      value === null || value === false
        ? []
        : [[name, typeof value === "object" ? JSON.stringify(value) : String(value)]],
    ),
  );
`;

/** Only `id` is a property of a model instance. */
const readKey = (key: string) => (key === 'id' ? '.id' : `.get("${key}")`);

/** The statements that create the records a new one refers to. */
function renderParents(options: ResourceTestOptions) {
	const imports = new Set<string>();

	const statements: string[] = [];

	const ids = new Map<string, string>();

	const inWorkspace = options.rls ? ', { workspace }' : '';

	let count = 0;

	/** One member serves every reference to an account. */
	let member: string | undefined;

	// Whoever acts under a parent must be allowed to view it: an administrator who owns it is,
	// whichever policy the parent was generated with.
	const acting = options.nested !== undefined;

	if (acting) {
		member = 'signedIn.id';
		statements.push(
			`  const signedIn = await app.user({ role: "admin"${options.rls ? ', workspace' : ''} });`,
		);
	}

	const create = ([column, fixture]: readonly [string, ParentFixture]): string => {
		const { className, key } = fixture.related;

		const named = () => `${className[0]?.toLowerCase()}${className.slice(1)}${++count}`;

		if (fixture.related.accountDirectory) {
			if (member === undefined) {
				member = named();
				statements.push(
					`  const ${member} = (await app.user(${options.rls ? '{ workspace }' : ''})).id;`,
				);
			}

			ids.set(column, member);

			return member;
		}

		const parentIds = fixture.parents.map((parent) => [parent[0], create(parent)] as const);

		const owner =
			fixture.optionalOwner && column === options.nested?.column ? ['user_id: signedIn.id'] : [];

		const variable = named();

		let expression: string;

		if (fixture.factory) {
			imports.add(
				`import { create${className}Factory } from ${options.specifier(fixture.factory.file)};`,
			);

			const factoryArguments = [
				...(fixture.factory.tenant ? [options.rls ? 'workspace' : '1'] : []),
				...parentIds.map(([, id]) => id),
			];

			expression = `create${className}Factory(${factoryArguments.join(', ')}).create(${owner.length ? `{ ${owner} }` : ''})`;
		} else {
			imports.add(`import { ${className} } from ${options.specifier(fixture.related.file)};`);

			const values = [
				...fixture.values.map(([name, value]) => `${name}: ${value}`),
				...parentIds.map(([name, id]) => `${name}: ${id}`),
				...owner,
			];

			expression = `${className}.create({}, {${values.length ? ` ${values.join(', ')} ` : ''}})`;
		}

		statements.push(
			`  const ${variable} = (await app.run(() => ${expression}${inWorkspace}))${readKey(key)};`,
		);
		ids.set(column, variable);

		return variable;
	};

	for (const parent of options.parents) {
		// The owner is who signs in: no record is made for it.
		if (!options.fields.some((spec) => spec.owner && spec.name === parent[0])) {
			create(parent);
		}
	}

	return { imports: [...imports], statements, ids, acting };
}

/** `base` with `entries` in place of its own. */
const overriding = (base: string, entries: readonly (string | false | undefined)[]) => {
	const given = entries.filter(Boolean);

	return given.length ? `{ ...${base}, ${given.join(', ')} }` : base;
};

/** A feature test of the generated resource that passes before the application edits anything. */
function renderResourceTest(options: ResourceTestOptions): string {
	const { routes, table, model, rls, nested } = options;

	const allow = options.allow ?? 'admins';

	const role = allow === 'admins' ? '{ role: "admin" }' : '';

	const parents = renderParents(options);

	/** The acting account, where `input()` makes it. */
	const account = parents.acting ? 'signedIn' : '';

	const fields = options.fields.filter(isRequestField);

	const owner = options.fields.find((spec) => spec.owner);

	// A request that names another account is answered as one that names none.
	const claim = owner && `${owner.name}: stranger`;

	const owned = owner && `${owner.name}: signedIn.id`;

	const actor = allow === 'admins' ? 'admin' : 'member';

	/** An allowed user's client, which with an owner knows both accounts. */
	const writer = owner
		? `${account ? '' : `  const signedIn = await app.user(${role});\n`}  const client = app.actingAs(signedIn);
  const stranger = (await app.user()).id;`
		: account
			? `  const client = app.actingAs(${account});`
			: `  const client = await ${actor}();`;

	// An edit form sends nothing for `null`, so it types a value where an API update clears one.
	const entries = (name: 'create' | 'update' | 'edit') =>
		fields.map((spec) => {
			const parent = parents.ids.get(spec.name);

			const typed = testValue(name === 'edit' ? { ...spec, nullable: false } : spec);

			const value =
				parent === undefined
					? typed[name === 'create' ? 'create' : 'update']
					: name === 'update' && spec.nullable
						? 'null'
						: parent;

			return `${spec.name}: ${value}`;
		});

	const object = (name: 'create' | 'update' | 'edit', indent: string) =>
		entries(name)
			.map((entry) => `${indent}${entry},\n`)
			.join('');

	const parent = nested && parents.ids.get(nested.column);

	const edits = options.web?.form && fields.some((spec) => spec.nullable) ? 'edits' : 'changes';

	const declared = (indent: string) =>
		edits === 'edits'
			? `\n\n${indent}const edits = {\n${object('edit', `${indent}  `)}${indent}};`
			: '';

	// Values that need records are built per test: every test starts from an empty database.
	const built = parents.statements.length > 0;

	const values = built
		? `/** A new record's fields${rls ? ', with what they refer to in that workspace' : ', with what they refer to'}. */
async function input(${rls ? 'workspace = 1' : ''}) {
${parents.statements.join('\n')}

  const values = {
${object('create', '    ')}  };

  const changes = {
${object('update', '    ')}  };${declared('  ')}

  return { values, changes${edits === 'edits' ? ', edits' : ''}${nested ? `, ${nested.param}: ${parent}` : ''}${account ? `, ${account}` : ''} };
}`
		: `const values = {
${object('create', '  ')}};

const changes = {
${object('update', '  ')}};${declared('')}`;

	const setUp = (names: string[]) => {
		const used = names.filter(Boolean).join(', ');

		return built && used ? `  const { ${used} } = await input();\n\n` : '';
	};

	const route = (action: string, id?: string) => {
		const params = [...(nested ? [nested.param] : []), ...(id ? [id] : [])];

		return params.length
			? `["${routes}.${action}", { ${params.join(', ')} }]`
			: `"${routes}.${action}"`;
	};

	const routeFor = (action: string) => route(action, 'id: record.id');

	// The parent is the one in the URL: the server does not read the one a body names.
	const posted = overriding('values', [nested && `${nested.column}: 2_147_483_647`, claim]);

	const expected = overriding('values', [nested && `${nested.column}: ${nested.param}`, owned]);

	// What a create without any field is told it lacks.
	const required = fields.filter((spec) => !spec.nullable && spec.default === undefined);

	// An account reference is a string of its own rules.
	const long = fields.find((spec) => spec.type === 'string' && !spec.relation);

	/** A value each rule of the generated requests refuses, one field at a time. */
	const wrong = fields.flatMap((spec) => [
		...(spec.nullable ? [] : [`["${spec.name}", null]`]),
		...(spec.type === 'string' && !spec.relation ? [`["${spec.name}", ${tooLong(spec)}]`] : []),
		// The generated requests hold an account reference to the workspace's members, and no
		// member has this id: it is refused as an account of another workspace would be.
		...(rls && spec.relation?.related.accountDirectory ? [`["${spec.name}", 2_147_483_647]`] : []),
	]);

	const param = nested ? nested.param : '';

	/** A record that exists, and the version of it that writes are conditional on. */
	const stored = `  const created = (await client.post(${route('store')}, ${posted})).assertCreated();

  const record = { id: created.json.id };

  const match = await client.get(${routeFor('show')});
`;

	const invalid = wrong.length
		? `
test("invalid input is refused", async () => {
${setUp(['values', param, account])}${writer}
${
	required.length
		? `
  (await client.post(${route('store')}, {})).assertInvalid(${required.map(({ name }) => `"${name}"`).join(', ')}).assertJsonPath("code", "validation_failed");
`
		: ''
}
${stored}
  // A new record and a changed one are held to the same rules.
  for (const [name, value] of [
${wrong.map((entry) => `    ${entry},\n`).join('')}  ] as const) {
    (await client.post(${route('store')}, { ...values, [name]: value })).assertInvalid(name).assertJsonPath("code", "validation_failed");
    (await client.patch(${routeFor('update')}, { [name]: value }, { match })).assertInvalid(name).assertJsonPath("code", "validation_failed");
  }
});
`
		: '';

	const web = options.web;

	// An unticked box is a value of its own: a form of nothing but boxes is accepted.
	const refused = long
		? `formData({ ...values, ${long.name}: ${tooLong(long)} })`
		: required.some((spec) => spec.type !== 'boolean')
			? 'new URLSearchParams()'
			: undefined;

	const webTest = web
		? renderWebTest(web, {
				table,
				setUp: setUp(web.form ? ['values', 'changes', edits === 'edits' ? edits : ''] : ['values']),
				store: `${routes}.store`,
				edits,
				refused,
				writer,
				actor,
				claim,
				owned,
			})
		: '';

	const imports = [
		`import { ${nested && allow === 'owner' ? 'expect, ' : ''}test } from "bun:test";`,
		'import { useApplication } from "@getstrata/framework/testing";',
		...parents.imports,
		...(web ? [`import ${web.page.component.name} from ${web.page.component.from};`] : []),
		...(rls
			? [`import ${model.isDefault ? model.name : `{ ${model.name} }`} from ${model.from};`]
			: []),
	];

	const otherWorkspace = rls
		? `
test("a signed-in account that is no member of the workspace is refused", async () => {
${setUp(['values', param])}  const elsewhere = await app.workspace();

  // ${allow === 'admins' ? 'An administrator' : 'A user'}, but of another workspace.
  const outsider = app.actingAs(await app.user({ ${allow === 'admins' ? 'role: "admin", ' : ''}workspace: elsewhere }));

  // To this workspace: with subdomains, the outsider's client would send to their own.
  const here = { headers: { host: "test.local" } };

  (await outsider.get(${route('index')}, here)).assertForbidden();
  (await outsider.post(${route('store')}, values, here)).assertForbidden();
});

test("a record of another workspace is not found", async () => {
  const other = await app.workspace();
${built ? `\n  const { values${param ? `, ${param}` : ''} } = await input(other.id);\n` : ''}
${owner ? '  const author = (await app.user({ workspace: other })).id;\n' : ''}  const record = await app.run(() => ${model.name}.create({}, ${overriding('values', [nested && `${nested.column}: ${param}`, owner && `${owner.name}: author`])}), {
    workspace: other,
  });

  (await (await ${actor}()).get(${routeFor('show')})).assertNotFound();
});
`
		: '';

	/** What the policy keeps from a signed-in user it does not allow. */
	const refusal = {
		users: '',
		admins: `test("a member is refused", async () => {
${setUp(['values', 'changes', param, account])}  const member = app.actingAs(await app.user());

  (await member.get(${route('index')})).assertForbidden();
  (await member.post(${route('store')}, values)).assertForbidden();

  // A record that exists is not found for one who may not see or change it.
${writer}

${stored}
  (await member.get(${routeFor('show')})).assertNotFound();
  (await member.patch(${routeFor('update')}, changes, { match })).assertNotFound();
  (await member.delete(${routeFor('destroy')}, { match })).assertNotFound();
});

`,
		owner: `test("another user neither lists nor reaches the record", async () => {
${setUp(['values', 'changes', param, account])}${writer}

${stored}
  const other = await member();

  ${
		nested
			? `// The parent's policy may keep its list from them as well.
  const listed = await other.get(${route('index')});

  expect([200, 404]).toContain(listed.status);
  expect(listed.json.data ?? []).toEqual([]);`
			: `(await other.get(${route('index')})).assertOk().assertJsonPath("data", []);`
	}
  (await other.get(${routeFor('show')})).assertNotFound();
  (await other.patch(${routeFor('update')}, changes, { match })).assertNotFound();
  (await other.delete(${routeFor('destroy')}, { match })).assertNotFound();
});

`,
	}[allow];

	const tests = `test("a guest is refused", async () => {
${setUp(['values', param])}
  (await app.get(${route('index')})).assertUnauthorized();
  (await app.post(${route('store')}, values)).assertUnauthorized();
});

${refusal}test("${allow === 'admins' ? 'an administrator' : 'a signed-in user'} creates, reads, lists, updates and deletes", async () => {
${setUp(['values', 'changes', param, account])}${writer}

  const created = (await client.post(${route('store')}, ${posted}))
    .assertCreated()
    .assertJson(${expected});

  const record = { id: created.json.id };

  const shown = (await client.get(${routeFor('show')})).assertOk().assertJson(values);

  (await client.get(${route('index')})).assertOk().assertJsonPath("data.0.id", record.id);

  // Writes to one record are conditional on the version that was read.
  (await client.patch(${routeFor('update')}, ${overriding('changes', [claim])}, { match: shown })).assertOk().assertJson(${overriding('changes', [owned])});

  const current = await client.get(${routeFor('show')});

  (await client.delete(${routeFor('destroy')}, { match: current })).assertNoContent();

  await app.assertDatabaseMissing("${table}", record);${
		nested
			? `

  (await client.get(["${routes}.index", { ${nested.param}: 2_147_483_647 }])).assertNotFound();`
			: ''
	}
});
${invalid}${webTest}${otherWorkspace}`;

	const helper = tests.includes(`await ${actor}()`)
		? `\nconst ${actor} = async () => app.actingAs(await app.user(${role}));\n`
		: '';

	return `${imports.join('\n')}

const app = useApplication();
${helper}
${values}
${web?.form ? `\n${FORM_DATA}` : ''}
${tests}`;
}

export type { WebPages };
export { readKey, renderResourceTest };
