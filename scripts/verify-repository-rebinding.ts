/** Native consumer proof; no runtime SQL, adapter replacement or package patch. */
import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../src/core/database/postgresNative';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

const publishedVersion = process.argv.find((arg) => arg.startsWith('--published='))?.slice(12);

const phaseAdmission = process.argv.includes('--provider-phase-admission');

const modelWriteHooks = process.argv.includes('--model-write-hooks');

const nativeRouteContracts = process.argv.includes('--native-route-contracts');

const modelAttributeContracts = process.argv.includes('--model-attribute-contracts');

const modelRegistryContracts = process.argv.includes('--model-registry-contracts');

const modelQueryContracts = process.argv.includes('--model-query-contracts');

const relationQueryContracts = process.argv.includes('--relation-query-contracts');

const auditExportContracts = process.argv.includes('--audit-export-contracts');

const routeCollisionContracts = process.argv.includes('--route-collision-contracts');

const redisProtocolContracts = process.argv.includes('--redis-protocol-contracts');

// The tenancy flag below selects the profile; audit export qualification needs RLS.
const fixture = await createGeneratedSecurityApp(
	auditExportContracts ? 'rls' : 'none',
	[
		// These installed route consumers exercise session-backed CSRF admission.
		nativeRouteContracts || routeCollisionContracts ? '--frontend=react' : '--frontend=api',
		auditExportContracts ? '--tenancy=rls' : '--tenancy=none',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
		'--no-scim',
		'--no-metrics',
		'--no-docker',
	],
	{ publishedVersion, parentDirectory: process.env.STARTER_JOURNEY_PARENT },
);

const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([key]) =>
			['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL'].includes(key),
		),
	),
	DATABASE_URL: fixture.runtimeUrl,
	APP_DATABASE_URL: fixture.runtimeUrl,
	OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
	APP_ENV: 'local',
	APP_URL: 'http://127.0.0.1:3000',
	AUTH_DEV_HEADERS: 'true',
	TENANCY_DRIVER: auditExportContracts ? 'rls' : 'none',
	// The platform probe table has no tenant data. The separate access check below
	// proves that declaring it shared does not grant the runtime role access.
	...(auditExportContracts && { RLS_UNISOLATED_TABLES: 'rebinding_items' }),
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
	MAIL_DRIVER: 'log',
	OTEL_SDK_DISABLED: 'true',
	// The generated app has accounts: sessions, signed links and API tokens need their
	// secrets, and MFA (on by default) needs a keyring.
	SESSION_SECRET: 'rebinding-session-secret-0f3e5d9b14c2a7bd',
	TOKEN_HASH_PEPPER: 'rebinding-token-pepper-7a29c0f3e5d9',
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	STRATA_QUALIFY_MODEL_WRITE_HOOKS: String(modelWriteHooks),
};

let child: ReturnType<typeof Bun.spawn> | undefined;

let closing: Promise<void> | undefined;

function cleanup(): Promise<void> {
	closing ??= (async () => {
		try {
			if (child && child.exitCode === null) {
				const ending = child;

				const deadline = setTimeout(() => {
					if (ending.exitCode === null) {
						ending.kill('SIGKILL');
					}
				}, 5000);

				try {
					ending.kill('SIGTERM');
					await ending.exited;
				} finally {
					clearTimeout(deadline);
				}
			}
		} finally {
			await fixture.close();
		}
	})();

	return closing;
}

const terminate = () => {
	void cleanup().finally(() => process.exit(143));
};

process.once('SIGTERM', terminate);

async function run(args: string[], overrides: Record<string, string> = {}) {
	const operation = Bun.spawn([process.execPath, ...args], {
		cwd: fixture.app,
		env: { ...env, ...overrides },
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60000,
		killSignal: 'SIGTERM',
	});

	child = operation;
	const [code, out, err] = await Promise.all([
		operation.exited,
		new Response(operation.stdout).text(),
		new Response(operation.stderr).text(),
	]);

	assert.equal(code, 0, `Installed consumer command failed (${args.join(' ')}):\n${out}${err}`);

	return out;
}

async function grantPlatformRebindingAccess() {
	const role = decodeURIComponent(new URL(fixture.runtimeUrl).username);

	assert.match(role, /^[a-z_][a-z0-9_]{0,62}$/i);
	const runtime = new SQL({ ...postgresUrlOptions(fixture.runtimeUrl), max: 1 });

	const owner = new SQL({ ...postgresUrlOptions(fixture.migrationUrl), max: 1 });

	try {
		// The default RLS profile grants no access to this unscoped platform fixture.
		await assert.rejects(
			runtime.unsafe('SELECT id FROM rebinding_items'),
			/permission denied for table rebinding_items/,
		);
		const privileges = modelWriteHooks ? 'SELECT, INSERT, UPDATE' : 'SELECT, INSERT';

		await owner.unsafe(`
			GRANT ${privileges} ON rebinding_items TO "${role}";
			GRANT USAGE ON SEQUENCE rebinding_items_id_seq TO "${role}";
		`);
	} finally {
		await Promise.all([runtime.close(), owner.close()]);
	}
}

try {
	// Application schema belongs to an explicit migration, never the runtime client.
	await writeFile(
		join(fixture.app, 'src/db/migrations/9999_rebinding_items.ts'),
		`import type { Migration } from "@getstrata/core/database/migrations/types";
import { Schema } from "@getstrata/core/database/schema";
const migration: Migration = {
  name: "9999_rebinding_items",
  async up(db) { await Schema.run(db, schema => { schema.create("rebinding_items", table => { table.id(); table.string("scope"); table.string("label"); }); }); },
  async down(db) { await Schema.run(db, schema => { schema.drop("rebinding_items"); }); },
};
export default migration;
`,
	);

	if (redisProtocolContracts) {
		await writeFile(
			join(fixture.app, 'src/db/migrations/9998_queue_drain_effects.ts'),
			`import type { Migration } from "@getstrata/core/database/migrations/types";
const migration: Migration = {
  name: "9998_queue_drain_effects",
  async up(db) { await db.unsafe("CREATE TABLE queue_drain_effects (transport TEXT PRIMARY KEY)"); },
  async down(db) { await db.unsafe("DROP TABLE queue_drain_effects"); },
};
export default migration;
`,
		);
	}

	if (relationQueryContracts) {
		await writeFile(
			join(fixture.app, 'src/db/migrations/9998_relation_queries.ts'),
			`import type { Migration } from "@getstrata/core/database/migrations/types";
import { Schema } from "@getstrata/core/database/schema";
const migration: Migration = {
  name: "9998_relation_queries",
  async up(db) { await Schema.run(db, schema => {
    schema.create("relation_bridges", table => { table.id(); table.integer("parent_id"); });
    schema.create("relation_far", table => { table.id(); table.integer("bridge_id"); table.integer("tenant_id"); table.string("name"); table.softDeletes(); });
    schema.create("relation_pivot", table => { table.id(); table.integer("parent_id"); table.integer("far_id"); });
  }); },
  async down(db) { await Schema.run(db, schema => {
    schema.drop("relation_pivot"); schema.drop("relation_far"); schema.drop("relation_bridges");
  }); },
};
export default migration;
`,
		);
	}

	await run([join(fixture.app, 'node_modules/@getstrata/cli/cli.ts'), 'migrate'], {
		MIGRATION_DATABASE_URL: fixture.migrationUrl,
	});

	if (auditExportContracts) {
		await grantPlatformRebindingAccess();
	}

	const consumer = join(fixture.app, 'src/qualification/repositoryRebinding.ts');

	await mkdir(join(fixture.app, 'src/qualification'));
	await copyFile(
		join(import.meta.dir, '../tests/fixtures/repositoryRebindingConsumer.ts'),
		consumer,
	);
	const phaseConsumer = join(fixture.app, 'src/qualification/providerPhases.ts');

	if (phaseAdmission) {
		// The generated app discovers this module, so its provider runs in every boot below.
		await mkdir(join(fixture.app, 'src/modules/phase-probe'), { recursive: true });
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/providerPhaseModule.ts'),
			join(fixture.app, 'src/modules/phase-probe/index.ts'),
		);
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/providerPhaseConsumer.ts'),
			phaseConsumer,
		);
	}

	await copyFile(
		join(import.meta.dir, '../tests/fixtures/modelWriteHookConsumer.ts'),
		join(fixture.app, 'src/qualification/modelWriteHookConsumer.ts'),
	);
	const attributeConsumer = join(fixture.app, 'src/qualification/modelAttributes.ts');

	const registryConsumer = join(fixture.app, 'src/qualification/modelRegistry.ts');

	const queryConsumer = join(fixture.app, 'src/qualification/modelQuery.ts');

	const relationConsumer = join(fixture.app, 'src/qualification/relationQueries.ts');

	const collisionConsumer = join(fixture.app, 'src/qualification/routeCollision.ts');

	const redisConsumer = join(fixture.app, 'src/qualification/redisProtocols.ts');

	if (redisProtocolContracts) {
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/redisProtocolConsumer.ts'),
			redisConsumer,
		);
	}

	if (routeCollisionContracts) {
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/routeCollisionConsumer.ts'),
			collisionConsumer,
		);
	}

	if (relationQueryContracts) {
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/relationQueryConsumer.ts'),
			relationConsumer,
		);
	}

	const auditConsumer = join(fixture.app, 'src/qualification/auditExport.ts');

	if (auditExportContracts) {
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/auditExportConsumer.ts'),
			auditConsumer,
		);
	}

	if (modelQueryContracts) {
		await copyFile(join(import.meta.dir, '../tests/fixtures/modelQueryConsumer.ts'), queryConsumer);
	}

	if (modelRegistryContracts) {
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/modelRegistryConsumer.ts'),
			registryConsumer,
		);
	}

	if (modelAttributeContracts) {
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/modelAttributeConsumer.ts'),
			attributeConsumer,
		);
	}

	const nativeConsumer = join(fixture.app, 'src/qualification/nativeRoutes.ts');

	if (nativeRouteContracts) {
		await copyFile(
			join(import.meta.dir, '../tests/fixtures/nativeRouteConsumer.ts'),
			nativeConsumer,
		);
	}

	await run(['run', 'check']);
	console.log((await run([consumer])).trim());

	if (phaseAdmission) {
		console.log((await run([phaseConsumer])).trim());
	}

	if (nativeRouteContracts) {
		console.log((await run([nativeConsumer])).trim());
	}

	if (modelAttributeContracts) {
		console.log((await run([attributeConsumer])).trim());
	}

	if (modelRegistryContracts) {
		console.log((await run([registryConsumer])).trim());
	}

	if (modelQueryContracts) {
		console.log((await run([queryConsumer])).trim());
	}

	if (relationQueryContracts) {
		console.log((await run([relationConsumer])).trim());
	}

	if (routeCollisionContracts) {
		console.log((await run([collisionConsumer])).trim());
	}

	if (redisProtocolContracts) {
		const redisUrl = process.env.REDIS_URL;

		assert.ok(redisUrl, 'Provide the explicit dedicated Redis fixture URL.');
		console.log(
			(
				await run([redisConsumer], {
					REDIS_URL: redisUrl,
					APP_KEY_PREFIX: `strata-protocol-${crypto.randomUUID()}`,
				})
			).trim(),
		);
	}

	if (auditExportContracts) {
		console.log((await run([auditConsumer])).trim());
	}
} finally {
	process.off('SIGTERM', terminate);
	await cleanup();
}
