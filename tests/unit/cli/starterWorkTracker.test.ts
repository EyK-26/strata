import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveTemplateRoot } from '../../../packages/strata-starter/src/generate.ts';
import { defaultLayers } from '../../../packages/strata-starter/src/presets.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';
import {
	generateWorkTrackerProject,
	WORK_TRACKER_ARTIFACTS,
	workTrackerPlan,
} from '../../helpers/workTracker/generateWorkTracker.ts';
import { renderWorkTrackerMigration } from '../../helpers/workTracker/renderWorkTracker.ts';

const owned: string[] = [];

afterEach(() => {
	for (const path of owned.splice(0)) {
		rmSync(path, { recursive: true, force: true });
	}
});
test('reference requirements fail before output is acquired', () => {
	const root = mkdtempSync(join(tmpdir(), 'strata-work-contract-'));

	owned.push(root);
	const targetDir = join(root, 'app');

	expect(() =>
		generateWorkTrackerProject({
			projectName: 'app',
			targetDir,
			layers: defaultLayers(),
			templateRoot: resolveTemplateRoot(),
		}),
	).toThrow('Work tracker requires user authentication and tenant isolation');
	expect(existsSync(targetDir)).toBe(false);
});
for (const [frontend, auth] of [
	['react', 'cookie'],
	['api', 'token'],
] as const) {
	test(`reference ${frontend}/${auth} emits one shared domain and complete wiring`, () => {
		const root = mkdtempSync(join(tmpdir(), 'strata-work-contract-'));

		owned.push(root);
		const targetDir = join(root, 'app');

		const layers = fixtureLayers(
			parseFixtureArgs([
				'app',
				'--yes',
				`--frontend=${frontend}`,
				`--auth=${auth}`,
				'--tenancy=rls',
			]),
		);

		const plan = generateWorkTrackerProject({
			projectName: 'app',
			targetDir,
			layers,
			templateRoot: resolveTemplateRoot(),
		});

		const artifacts = [...plan.artifacts, ...WORK_TRACKER_ARTIFACTS];

		const manifest = JSON.parse(readFileSync(join(targetDir, '.strata/generator.json'), 'utf8'));

		for (const artifact of artifacts) {
			expect(existsSync(join(targetDir, artifact))).toBe(true);
			expect(manifest.emittedArtifacts).toContain(artifact);
		}

		for (const artifact of artifacts.filter((path) => /\.tsx?$/.test(path))) {
			expect(() =>
				new Bun.Transpiler({ loader: artifact.endsWith('.tsx') ? 'tsx' : 'ts' }).transformSync(
					readFileSync(join(targetDir, artifact), 'utf8'),
				),
			).not.toThrow();
		}

		const read = (path: string) => readFileSync(join(targetDir, path), 'utf8');

		expect(read('src/bootstrap/createApp.ts')).toContain(
			'outbox: { listeners, token: WORK_TRACKER_OUTBOX }',
		);
		expect(read('src/models/register.ts')).toContain(
			'modelDefinitions = Object.freeze([WorkProject, WorkTask,',
		);
		expect(read('src/outbox/registry.ts')).toContain('[workTrackerListener]');
		for (const [kind, name] of [
			['api', 'workTrackerApiRoutes'],
			['web', 'workTrackerWebRoutes'],
		]) {
			expect(read(`src/routes/${kind}.ts`)).toMatch(
				new RegExp(`return composeRouteMaps\\(.*${name}\\(context\\)\\);`),
			);
		}

		expect(read('src/domain/workTracker.ts')).toContain(
			'await gate(tx).authorize("work","mutateTask",principal,organizationId)',
		);
		expect(read('src/domain/workTracker.ts')).toContain('publisher.publish(tx,"work.changed"');
		expect(read('src/domain/workTracker.ts')).toContain(
			'DB.run(database, () => DB.transaction(work))',
		);
		expect(read('src/domain/workTracker.ts')).toContain(
			'WorkTask.where({ id: taskId, ...organizationScope(organizationId) }).lockForUpdate().first()',
		);
		expect(read('src/domain/workTracker.ts')).toContain('await task.update({ status: "done" });');
		expect(read('src/models/workTracker.ts')).toContain(
			'this.hasMany(() => WorkTask, "project_id")',
		);
		expect(read('src/http/controllers/WorkTrackerController.ts')).toContain(
			'ports.established.tenant.id',
		);
		expect(read('src/http/controllers/WorkTrackerController.ts')).toContain(
			'currentRequestMeta().resolveCsrfToken?.()',
		);

		const migration = read('src/db/migrations/0007_work_tracker.ts');

		expect(migration).toContain('  name: "0007_work_tracker",\n\n  async up(db) {');
		expect(migration).toContain('  },\n\n  async down(db) {');
	});
}

test('the RLS work tracker checks tenant ownership without a session bypass', () => {
	const layers = fixtureLayers(parseFixtureArgs(['--yes', '--auth=token', '--tenancy=rls']));

	const sql = renderWorkTrackerMigration(workTrackerPlan({ layers }));

	expect(sql).toContain(
		'CREATE POLICY work_tenant_scope ON work_tasks USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
	);
	expect(sql).not.toContain('app.bypass_rls');
	expect(sql).not.toContain('app_bypass_rls');
});
