import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { defaultLayers } from '../../../packages/strata-starter/src/presets.ts';
import { renderWorkTrackerMigration } from '../../../packages/strata-starter/src/renderWorkTracker.ts';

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
		generateProject({
			projectName: 'app',
			targetDir,
			layers: defaultLayers(),
			reference: 'work-tracker',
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

		const layers = layersFromFlags(
			parseCreateStrataArgs([
				'app',
				'--yes',
				`--frontend=${frontend}`,
				`--auth=${auth}`,
				'--tenancy=rls',
			]),
		);

		const plan = compileStarterFeatures(layers, 'work-tracker');

		expect(plan.requirements).toContainEqual({
			feature: 'reference:work-tracker',
			capability: 'auth:users',
		});
		expect(plan.requirements).toContainEqual({
			feature: 'reference:work-tracker',
			capability: 'tenancy:enabled',
		});
		generateProject({
			projectName: 'app',
			targetDir,
			layers,
			reference: 'work-tracker',
			templateRoot: resolveTemplateRoot(),
		});
		for (const artifact of plan.artifacts) {
			expect(existsSync(join(targetDir, artifact))).toBe(true);
		}

		for (const artifact of plan.artifacts.filter((path) => /\.tsx?$/.test(path))) {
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
			'workTrackerRepositories as repositoryDefinitions',
		);
		expect(read('src/outbox/registry.ts')).toContain('[workTrackerListener]');
		expect(read('src/domain/workTracker.ts')).toContain(
			'await gate(tx).authorize("work","mutateTask",principal,organizationId)',
		);
		expect(read('src/domain/workTracker.ts')).toContain('publisher.publish(tx,"work.changed"');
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
	const layers = layersFromFlags(parseCreateStrataArgs(['--yes', '--auth=token', '--tenancy=rls']));

	const sql = renderWorkTrackerMigration(compileStarterFeatures(layers, 'work-tracker'));

	expect(sql).toContain(
		'CREATE POLICY work_tenant_scope ON work_tasks USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
	);
	expect(sql).not.toContain('app.bypass_rls');
	expect(sql).not.toContain('app_bypass_rls');
});
