import type { FieldSpec } from './fields.ts';
import type { ParentFixture } from './relations.ts';
import { isRequestField, testValue } from './renderFields.ts';

interface ResourceTestOptions {
	readonly fields: readonly FieldSpec[];
	/** Records the belongsTo fields reference, by column. */
	readonly parents: readonly (readonly [string, ParentFixture])[];
	/** The quoted import specifier, relative to the test file, of an application source file. */
	readonly specifier: (file: string) => string;
	readonly route: string;
	readonly policyName: string;
	/** Import specifiers, relative to the test file, already quoted. */
	readonly createApp: string;
	readonly policy: string;
	readonly rls: boolean;
	/** React apps sign in with a session cookie; API apps with a bearer token. */
	readonly cookies: boolean;
	/** The resource is nested: `<base>/<id of the parent>/<segment>`. */
	readonly nested?: {
		readonly column: string;
		readonly base: string;
		readonly segment: string;
		readonly policyName: string;
		/** Quoted import specifier of the parent's policy. */
		readonly policy: string;
	};
}

/** Only `id` is a property of a model instance. */
const readKey = (key: string) => (key === 'id' ? '.id' : `.get("${key}")`);

/** The statements that create the parent records, and what they need imported. */
function renderParents(options: ResourceTestOptions) {
	const imports = new Set<string>();

	const statements: string[] = [];

	const ids = new Map<string, string>();

	let count = 0;

	const create = ([column, fixture]: readonly [string, ParentFixture]): string => {
		if (fixture.related.accountDirectory) {
			// The signed-in user, which the test creates and deletes itself.
			ids.set(column, 'id');

			return 'id';
		}

		const parentIds = fixture.parents.map((parent) => [parent[0], create(parent)] as const);

		const { className, table, key } = fixture.related;

		const variable = `${className[0]?.toLowerCase()}${className.slice(1)}${++count}`;

		let expression: string;

		if (fixture.factory) {
			imports.add(
				`import { create${className}Factory } from ${options.specifier(fixture.factory.file)};`,
			);

			const factoryArguments = [
				...(fixture.factory.tenant ? ['1'] : []),
				...parentIds.map(([, id]) => id),
			];

			expression = `create${className}Factory(${factoryArguments.join(', ')}).create()`;
		} else {
			imports.add(`import { ${className} } from ${options.specifier(fixture.related.file)};`);

			const values = [
				...fixture.values.map(([name, value]) => `${name}: ${value}`),
				...parentIds.map(([name, id]) => `${name}: ${id}`),
			];

			expression = `${className}.create({}, {${values.length ? ` ${values.join(', ')} ` : ''}})`;
		}

		statements.push(
			`    const ${variable} = (await inScope((session) => DB.run(session, () => ${expression})))${readKey(key)};`,
			`    cleanup.push(() =>
      inScope((session) =>
        session.execute({ text: 'DELETE FROM "${table}" WHERE "${key}" = $1', params: [${variable}] }),
      ),
    );`,
		);
		ids.set(column, variable);

		return variable;
	};

	for (const parent of options.parents) {
		create(parent);
	}

	return { imports: [...imports], statements, ids };
}

/** An HTTP test of the generated resource that passes before the application edits anything. */
function renderResourceTest(options: ResourceTestOptions): string {
	const { route, policyName, rls, cookies, nested } = options;

	const signIn = cookies
		? `    await client.withCsrf();

    const login = await client.postJson("/api/v1/auth/login", { email, password });

    expect(login.status).toBe(200);
    await login.text();
    await client.withCsrf();`
		: `    const login = await client.postJson("/api/v1/auth/login", {
      email,
      password,
      abilities: resourceAbilities("${route}"),
    });

    expect(login.status).toBe(200);

    const { token } = (await login.json()) as { token: string };

    client.actingAs({ bearer: token });`;

	const parents = renderParents(options);

	const fields = options.fields.filter((spec) => isRequestField(spec) && !spec.fromRoute);

	const parent = nested && parents.ids.get(nested.column);

	// Posted with a parent that is not the one in the URL, which the server does not read.
	const posted = nested ? `{ ...values, ${nested.column}: 2_147_483_647 }` : 'values';

	const object = (name: 'create' | 'update') =>
		fields
			.map((spec) => {
				const parent = parents.ids.get(spec.name);

				const value =
					parent === undefined
						? testValue(spec)[name]
						: name === 'update' && spec.nullable
							? 'null'
							: parent;

				return `      ${spec.name}: ${value},`;
			})
			.join('\n');

	// The generated requests hold an account reference to the workspace's members.
	const refusals = (rls ? fields.filter((spec) => spec.relation?.related.accountDirectory) : [])
		.map(
			({ name }, index) => `
    // No member has this id: it is refused as an account of another workspace would be.
    const refusal${index} = await client.postJson(path, { ...values, ${name}: 2_147_483_647 });

    expect(refusal${index}.status).toBe(422);
    expect(await refusal${index}.json()).toMatchObject({ details: { ${name}: expect.any(Array) } });
`,
		)
		.join('');

	const scope = parents.statements.length
		? `
    const inScope = <T>(work: (session: TransactionSession) => Promise<T>) =>
      ${
				rls
					? 'fixtures.workspaces.run(1, work);'
					: 'app.app.invoke({ kind: "command" }, ({ database }) => database.transaction(work));'
			}

${parents.statements.join('\n\n')}
`
		: '';

	const extraImports = parents.statements.length
		? `
import { DB } from "@getstrata/core/database/model";
import type { TransactionSession } from "@getstrata/core/database/session";`
		: '';

	return `import { expect, spyOn, test } from "bun:test";
import { createTestApp, testEnvironment } from "@getstrata/bootstrap/testing";${extraImports}${
		cookies
			? ''
			: `
import { resourceAbilities } from "@getstrata/core/http/resources";`
	}
import { createApp } from ${options.createApp};
import ${policyName} from ${options.policy};${
		nested ? `\nimport ${nested.policyName} from ${nested.policy};` : ''
	}${parents.imports.map((line) => `\n${line}`).join('')}

// Needs the migrated test database (\`bun run db:migrate:test\`).
const environment = testEnvironment(process.env, { rls: ${rls} });

${
	nested
		? `// The parent's id is filled in once the test has created one.
let path = "${nested.base}/1/${nested.segment}";`
		: `const path = "/api/v1/${route}";`
}

test.skipIf(!environment)("${route} over HTTP", async () => {
  const app = await createTestApp({
    environment: environment!,
    start: (environment) => createApp({ environment, migrate: false, testing: {} }),
  });

  const fixtures = app.app.testFixtures!;

  const actions = ["viewAny", "view", "create", "update", "delete"] as const;

  // The test decides what the policy answers, so it holds whatever ${policyName} allows.
  const policy = actions.map((action) =>
    spyOn(${policyName}.prototype, action).mockReturnValue(false),
  );

${
	nested
		? `
  const parentView = spyOn(${nested.policyName}.prototype, "view").mockReturnValue(true);
`
		: ''
}
  let userId: number | undefined;

  const cleanup: (() => Promise<unknown>)[] = [];

  try {
    expect((await app.get(path)).status).toBe(401);

    const { id, email, password } = await fixtures.users.create({ verified: true });

    userId = id;

    const client = app.client();

${signIn}
${scope}${
		nested
			? `
    path = "${nested.base}/" + ${parent} + "/${nested.segment}";
`
			: ''
	}
    const values = {
${object('create')}
    };

    const changes = {
${object('update')}
    };

    expect((await client.get(path)).status).toBe(403);
    expect((await client.postJson(path, values)).status).toBe(403);
    // The refusals came from the policy, not from the credential.
    expect(policy[0]).toHaveBeenCalled();
    expect(policy[2]).toHaveBeenCalled();

    for (const spy of policy) {
      spy.mockReturnValue(true);
    }
${refusals}
    let record: string | undefined;

    try {
      const created = await client.postJson(path, ${posted});

      expect(created.status).toBe(201);

      const body = (await created.json()) as { id: number };

      record = path + "/" + body.id;
      expect(body).toMatchObject(${nested ? `{ ...values, ${nested.column}: ${parent} }` : 'values'});

      const listed = await client.get(path);

      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({ data: expect.any(Array) });

      const shown = await client.get(record);

      expect(await shown.json()).toMatchObject(values);

      // Writes to one record are conditional on the version that was read.
      const updated = await client.patchJson(record, changes, {
        headers: { "If-Match": shown.headers.get("etag")! },
      });

      expect(await updated.json()).toMatchObject(changes);

      const current = await client.get(record);

      await current.text();

      const deleted = await client.deleteJson(record, undefined, {
        headers: { "If-Match": current.headers.get("etag")! },
      });

      expect(deleted.status).toBe(204);
      expect((await client.get(record)).status).toBe(404);
      record = undefined;
    } finally {
      // Left behind only when an expectation above failed.
      if (record) {
        const left = await client.get(record);

        await left.text();

        const removed = await client.deleteJson(record, undefined, {
          headers: { "If-Match": left.headers.get("etag") ?? "*" },
        });

        await removed.text();
      }
    }
  } finally {
    for (const spy of policy) {
      spy.mockRestore();
    }
${nested ? '\n    parentView.mockRestore();\n' : ''}
    for (const remove of cleanup.reverse()) {
      await remove();
    }

    if (userId !== undefined) {
      await fixtures.users.delete(userId);
    }

    await app.stop();
  }
}, 30_000);
`;
}

export { readKey, renderResourceTest };
