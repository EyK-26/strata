import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

import { APPLICATION_ENTRY } from './generated-app.ts';

const fixture = await createGeneratedSecurityApp('none', [
	'--frontend=react',
	'--auth=cookie',
	'--tenancy=none',
	'--cache=array',
	'--queue=sync',
	'--mail=log',
	'--no-scim',
	'--no-metrics',
	'--no-docker',
]);

const env = {
	...process.env,
	APP_ENV: 'local',
	DATABASE_URL: fixture.runtimeUrl,
	APP_DATABASE_URL: fixture.runtimeUrl,
	MIGRATION_DATABASE_URL: fixture.migrationUrl,
	TENANCY_DRIVER: 'none',
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
	MAIL_DRIVER: 'log',
	CSRF_TARGET_ORIGIN: undefined,
};

async function run(args: string[], expected = 0) {
	const proc = Bun.spawn([process.execPath, ...args], {
		cwd: fixture.app,
		env,
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60000,
	});

	const [stdout, stderr, exit] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	assert.equal(exit, expected, `${args.join(' ')}\n${stdout}\n${stderr}`);

	return stdout + stderr;
}

try {
	const cli = join(fixture.app, 'node_modules/.bin/strata');

	async function routeSources(): Promise<readonly (readonly [string, string])[]> {
		const paths = [
			APPLICATION_ENTRY,
			'src/config/app.ts',
			'strata.config.ts',
			'src/cli/register.ts',
		];

		async function sources(directory: string): Promise<void> {
			for (const entry of await readdir(join(fixture.app, directory), { withFileTypes: true })) {
				const path = `${directory}/${entry.name}`;

				if (entry.isDirectory()) {
					await sources(path);
				} else {
					paths.push(path);
				}
			}
		}

		for (const directory of ['src/routes', 'src/http', 'src/modules']) {
			if (existsSync(join(fixture.app, directory))) {
				await sources(directory);
			}
		}

		return Promise.all(
			paths
				.sort()
				.map(async (path) => [path, await readFile(join(fixture.app, path), 'utf8')] as const),
		);
	}

	const before = await routeSources();

	const migrations = await readdir(join(fixture.app, 'src/db/migrations'));

	assert.match(await run([cli, 'help']), /make:view/);
	await run([cli, 'make:view', 'reports/Summary']);
	await run([cli, 'make:view', 'partials/_card.tsx']);
	await run([cli, 'make:view', 'errors/404']);
	const template = join(fixture.app, 'resources/js/Pages/Reports/Summary.tsx');

	const source = await readFile(template, 'utf8');

	assert.match(await run([cli, 'make:view', 'reports/summary.tsx'], 1), /already exists/);
	assert.match(await run([cli, 'make:view', '../escape'], 1), /relative name/);
	assert.match(await run([cli, 'make:view', 'safe', '--force'], 1), /option/);
	assert.equal(await readFile(template, 'utf8'), source);
	assert.deepEqual(
		await routeSources(),
		before,
		'make:view must preserve composition, command registration and every module source',
	);
	assert.deepEqual(await readdir(join(fixture.app, 'src/db/migrations')), migrations);
	await writeFile(
		join(fixture.app, 'view-contract.tsx'),
		`import assert from "node:assert/strict";
import { renderToString } from "react-dom/server";
import Summary from "./resources/js/Pages/Reports/Summary.tsx";
import Card from "./resources/js/Pages/Partials/Card.tsx";
import NotFound from "./resources/js/Pages/Errors/404.tsx";

const html = renderToString(<Summary data={{ title: "Příliš žluťoučký", message: "<script>alert(1)</script>" }} />);
assert.ok(html.includes("Příliš žluťoučký"));
assert.ok(html.includes("&lt;script&gt;"));
assert.ok(!html.includes("<script>"));
for (const [Page, title] of [[Card, "Partials / Card"], [NotFound, "Errors / 404"]] as const) {
  const page = renderToString(<Page data={{}} />);
  assert.match(page, /^<section(?:\\s|>)/);
  assert.ok(page.includes("<h1>" + title + "</h1>"));
}
console.log(JSON.stringify({ installedView: true, escaped: true, accented: true }));
`,
	);
	assert.match(await run(['view-contract.tsx']), /"installedView":true/);
	await run(['run', 'check']);
	const views = join(fixture.app, 'resources/js/Pages'),
		kept = join(fixture.app, 'resources/js/Pages-kept');

	await rename(views, kept);
	try {
		await symlink(kept, views);
		assert.match(await run([cli, 'make:view', 'refused'], 1), /symbolic link/);
		assert.equal(await Bun.file(join(kept, 'Refused.tsx')).exists(), false);
	} finally {
		await rm(views);
		await rename(kept, views);
	}
	console.log(
		JSON.stringify({
			installedViewGenerator: true,
			reactRendered: true,
			escaped: true,
			noImplicitRoutesOrMigrations: true,
		}),
	);
} finally {
	await fixture.close();
}
