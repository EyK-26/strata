interface ResourceTestOptions {
	readonly route: string;
	readonly policyName: string;
	/** Import specifiers, relative to the test file, already quoted. */
	readonly createApp: string;
	readonly policy: string;
	readonly rls: boolean;
	/** React apps sign in with a session cookie; API apps with a bearer token. */
	readonly cookies: boolean;
}

/** An HTTP test of the generated resource that passes before the application edits anything. */
function renderResourceTest(options: ResourceTestOptions): string {
	const { route, policyName, rls, cookies } = options;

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

	return `import { expect, spyOn, test } from "bun:test";
import { createTestApp, testEnvironment } from "@getstrata/bootstrap/testing";${
		cookies
			? ''
			: `
import { resourceAbilities } from "@getstrata/core/http/resources";`
	}
import { createApp } from ${options.createApp};
import ${policyName} from ${options.policy};

// Needs the migrated test database (\`bun run db:migrate:test\`).
const environment = testEnvironment(process.env, { rls: ${rls} });

const path = "/api/v1/${route}";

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

  let userId: number | undefined;

  try {
    expect((await app.get(path)).status).toBe(401);

    const { id, email, password } = await fixtures.users.create({ verified: true });

    userId = id;

    const client = app.client();

${signIn}

    expect((await client.get(path)).status).toBe(403);
    expect((await client.postJson(path, { name: "Example" })).status).toBe(403);
    // The refusals came from the policy, not from the credential.
    expect(policy[0]).toHaveBeenCalled();
    expect(policy[2]).toHaveBeenCalled();

    for (const spy of policy) {
      spy.mockReturnValue(true);
    }

    let record: string | undefined;

    try {
      const created = await client.postJson(path, { name: "Example" });

      expect(created.status).toBe(201);
      record = path + "/" + ((await created.json()) as { id: number }).id;

      const listed = await client.get(path);

      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({ data: expect.any(Array) });

      const shown = await client.get(record);

      expect(await shown.json()).toMatchObject({ name: "Example" });

      // Writes to one record are conditional on the version that was read.
      const updated = await client.patchJson(
        record,
        { name: "Renamed" },
        { headers: { "If-Match": shown.headers.get("etag")! } },
      );

      expect(await updated.json()).toMatchObject({ name: "Renamed" });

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

    if (userId !== undefined) {
      await fixtures.users.delete(userId);
    }

    await app.stop();
  }
}, 30_000);
`;
}

export { renderResourceTest };
