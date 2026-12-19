/**
 * The work-tracker reference domain: a tenant-scoped commercial domain (organizations, projects,
 * tasks, an outbox listener) that acceptance tests add on top of a generated starter. It is not
 * part of the published generator; this helper writes its files and wires them into the
 * generated composition files.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import type { StarterFeaturePlan } from '../../../packages/strata-starter/src/featurePlan.ts';
import { generateProject } from '../../../packages/strata-starter/src/generate.ts';
import {
	type GenerateOptions,
	usesTenantTable,
} from '../../../packages/strata-starter/src/types.ts';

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
	'src/db/migrations/0007_work_tracker.ts',
]);

/** Replace `search` exactly once, so a template change fails here instead of rendering half-wired. */
function patch(path: string, search: string | RegExp, replacement: string): void {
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

	writeFileSync(path, source.replace(search, replacement));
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
	patch(join(src, 'config/auth.ts'), 'member: [],', 'member: ["work:access"],');
	const createApp = join(src, 'bootstrap/createApp.ts');

	patch(
		createApp,
		'import { modelDefinitions } from "../models/register.ts";',
		'import { modelDefinitions, repositoryDefinitions } from "../models/register.ts";',
	);
	patch(
		createApp,
		'import { ensureAppDatabase } from "./ensureDatabase.ts";\n',
		'import { ensureAppDatabase } from "./ensureDatabase.ts";\nimport { WORK_TRACKER_OUTBOX } from "../domain/workTracker.ts";\n',
	);
	patch(
		createApp,
		'  routes: applicationRoutes({ api: apiRoutes, web: webRoutes }),\n',
		'  routes: applicationRoutes({ api: apiRoutes, web: webRoutes }),\n  repositories: repositoryDefinitions,\n',
	);
	patch(
		createApp,
		'  outbox: { listeners },',
		'  outbox: { listeners, token: WORK_TRACKER_OUTBOX },',
	);

	const registry = join(src, 'outbox/registry.ts');

	patch(
		registry,
		'import type { DurableListener } from "@getstrata/core/events/outbox";\n',
		'import type { DurableListener } from "@getstrata/core/events/outbox";\nimport { workTrackerListener } from "../domain/workTracker.ts";\n',
	);
	patch(
		registry,
		'const listeners: readonly DurableListener[] = [];',
		'const listeners: readonly DurableListener[] = [workTrackerListener];',
	);

	const models = join(src, 'models/register.ts');

	writeFileSync(
		models,
		`${readFileSync(models, 'utf8')}
// This optional domain example supplies custom data-access repositories.
export { workTrackerRepositories as repositoryDefinitions } from "./workTracker.ts";
`,
	);

	for (const kind of ['api', 'web'] as const) {
		const routes = join(src, `routes/${kind}.ts`);

		const route = http[kind];

		if (!route) {
			throw new Error(`The work tracker renders ${kind} routes.`);
		}

		if (!readFileSync(routes, 'utf8').includes('AppRouteDeclarations')) {
			patch(
				routes,
				'import type { AppRouteMap,',
				'import type { AppRouteDeclarations, AppRouteMap,',
			);
		}

		patch(
			routes,
			'import { composeRouteMaps } from "@getstrata/bootstrap/routePlan";\n',
			'import { composeRouteMaps } from "@getstrata/bootstrap/routePlan";\nimport { WorkTrackerController } from "../http/controllers/WorkTrackerController.ts";\nimport { WORK_TRACKER_OUTBOX } from "../domain/workTracker.ts";\n',
		);
		patch(routes, '\n/** Register ', `\n${route.source}\n\n/** Register `);
		patch(
			routes,
			/\(_?context: ModuleRouteContext\): AppRouteMap/,
			'(context: ModuleRouteContext): AppRouteMap',
		);
		patch(
			routes,
			/return composeRouteMaps\(([^)]*(?:\([^)]*\)[^)]*)*)\);/,
			`return composeRouteMaps($1, ${route.name}(context));`,
		);
		// A file that had no routes composed nothing before.
		writeFileSync(
			routes,
			readFileSync(routes, 'utf8').replace('composeRouteMaps(, ', 'composeRouteMaps('),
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

	const manifestPath = join(targetDir, '.strata/generator.json');

	const manifest: { emittedArtifacts: string[] } = JSON.parse(readFileSync(manifestPath, 'utf8'));

	manifest.emittedArtifacts = [
		...new Set([...manifest.emittedArtifacts, ...Object.keys(files)]),
	].sort();
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Generate a starter application with the work-tracker reference domain. */
function generateWorkTrackerProject(options: GenerateOptions): StarterFeaturePlan {
	// Refuse before generation acquires the output directory.
	const plan = workTrackerPlan(options);

	generateProject(options);
	addWorkTrackerReference(options.targetDir, plan);

	return plan;
}

export {
	addWorkTrackerReference,
	generateWorkTrackerProject,
	WORK_TRACKER_ARTIFACTS,
	workTrackerPlan,
};
