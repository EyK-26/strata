/**
 * The work-tracker reference domain: a tenant-scoped commercial domain (organizations, projects,
 * tasks, an outbox listener) that acceptance tests add on top of a generated starter. It is not
 * part of the published generator; this helper writes its files and wires them into the
 * generated composition files.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import type { StarterFeaturePlan } from '../../../packages/strata-starter/src/featurePlan.ts';
import { generateProject } from '../../../packages/strata-starter/src/generate.ts';
import {
	type GenerateOptions,
	usesTenantTable,
} from '../../../packages/strata-starter/src/types.ts';
import { writeComposition } from '../../../scripts/generated-app.ts';

import {
	renderWorkTrackerDomain,
	renderWorkTrackerGuide,
	renderWorkTrackerHttp,
	renderWorkTrackerMigration,
	renderWorkTrackerModels,
} from './renderWorkTracker.ts';

/** The files the reference adds to a generated application. */
const WORK_TRACKER_ARTIFACTS = Object.freeze([
	'docs/WORK_TRACKER.md',
	'src/domain/workTracker.ts',
	'src/models/workTracker.ts',
	'src/http/controllers/WorkTrackerController.ts',
	'src/http/requests/WorkRequest.ts',
	'src/listeners/workTracker.ts',
	'src/db/migrations/0007_work_tracker.ts',
]);

/** Replace `search` exactly once, so a template change fails here instead of rendering half-wired. */
function patch(
	path: string,
	search: string | RegExp,
	replacement: string | ((match: string, ...groups: string[]) => string),
): void {
	const source = readFileSync(path, 'utf8');

	const matches =
		typeof search === 'string'
			? source.split(search).length - 1
			: (source.match(new RegExp(search, 'g')) ?? []).length;

	if (matches !== 1) {
		throw new Error(
			`Work tracker wiring expected one match of ${String(search)} in ${path}, found ${matches}.`,
		);
	}

	writeFileSync(
		path,
		typeof replacement === 'string'
			? source.replace(search, replacement)
			: source.replace(search, replacement),
	);
}

/** Compile the starter plan, refusing layers the reference cannot run on. */
function workTrackerPlan(options: Pick<GenerateOptions, 'layers'>): StarterFeaturePlan {
	if (!usesTenantTable(options.layers.tenancy)) {
		throw new Error('Work tracker requires user authentication and tenant isolation.');
	}

	return compileStarterFeatures(options.layers);
}

/** Wire the reference into an application `generateProject` rendered from `plan`. */
function addWorkTrackerReference(targetDir: string, plan: StarterFeaturePlan): void {
	const src = join(targetDir, 'src');

	const http = renderWorkTrackerHttp();

	const files: Record<string, string> = {
		'docs/WORK_TRACKER.md': renderWorkTrackerGuide(),
		'src/domain/workTracker.ts': renderWorkTrackerDomain(),
		'src/models/workTracker.ts': renderWorkTrackerModels(),
		'src/listeners/workTracker.ts':
			'export { workTrackerListener as default } from "../domain/workTracker.ts";\n',
		'src/db/migrations/0007_work_tracker.ts': renderWorkTrackerMigration(plan),
		...Object.fromEntries(
			Object.entries(http.files).map(([path, source]) => [`src/${path}`, source]),
		),
	};

	for (const [path, source] of Object.entries(files)) {
		mkdirSync(dirname(join(targetDir, path)), { recursive: true });
		writeFileSync(join(targetDir, path), source);
	}

	// The workspace capability admits the transport. Organization policies below
	// independently decide which records and mutations the principal may access.
	patch(
		join(src, 'config/auth.ts'),
		/scim: (?:true|false),\n/,
		(line: string) =>
			`${line}  workspaceGrants: { owner: [], admin: [], member: ["work:access"] },\n`,
	);

	// Only an application with pages has web routes.
	const kinds = existsSync(join(src, 'routes/web.ts'))
		? (['api', 'web'] as const)
		: (['api'] as const);

	for (const kind of kinds) {
		const routes = join(src, `routes/${kind}.ts`);

		patch(
			routes,
			/import \{ ([^}]*) \} from "@getstrata\/bootstrap\/routes";\n/,
			(_line: string, names: string) =>
				`import { ${[...new Set([...names.split(', '), 'get', 'post'])].join(', ')} } from "@getstrata/bootstrap/routes";\nimport { WorkTrackerController } from "../http/controllers/WorkTrackerController.ts";\n`,
		);
		patch(
			routes,
			'export default defineRoutes({',
			`export default defineRoutes({\n${http.routes[kind]}`,
		);
	}

	const readme = join(targetDir, 'README.md');

	writeFileSync(
		readme,
		`${readFileSync(readme, 'utf8')}
## Work tracker reference

Open \`/work\` after signing in to the server app. See [the reference workflow](docs/WORK_TRACKER.md) for roles, API actions and the durable worker.
`,
	);
}

/** Generate a starter application with the work-tracker reference domain. */
function generateWorkTrackerProject(options: GenerateOptions): StarterFeaturePlan {
	// Refuse before generation acquires the output directory.
	const plan = workTrackerPlan(options);

	generateProject(options);
	writeComposition(options.targetDir);
	addWorkTrackerReference(options.targetDir, plan);

	return plan;
}

export {
	addWorkTrackerReference,
	generateWorkTrackerProject,
	WORK_TRACKER_ARTIFACTS,
	workTrackerPlan,
};
