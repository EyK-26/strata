/**
 * The work-tracker reference domain: a workspace-scoped commercial domain (organizations, projects,
 * tasks, an outbox listener) that acceptance tests add on top of a generated starter. It is not
 * part of the published generator; this helper writes its files and wires them into the
 * generated composition files.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { decide, type Decisions } from '../../../packages/create-strata/src/decisions.ts';
import {
	type GenerateOptions,
	generateProject,
} from '../../../packages/create-strata/src/generate.ts';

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

/** Decide from the flags, refusing those the reference cannot run on. */
function workTrackerPlan(options: Pick<GenerateOptions, 'flags'>): Decisions {
	const plan = decide(options.flags);

	if (!plan.workspaces) {
		throw new Error('Work tracker requires user authentication and workspace isolation.');
	}

	return plan;
}

/** Wire the reference into an application `generateProject` rendered from `plan`. */
function addWorkTrackerReference(targetDir: string, plan: Decisions): void {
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
	const pages = existsSync(join(src, 'routes/web.ts'));

	for (const [path, source] of pages ? Object.entries(http.pages) : []) {
		mkdirSync(dirname(join(targetDir, path)), { recursive: true });
		writeFileSync(join(targetDir, path), source);
	}

	for (const kind of pages ? (['api', 'web'] as const) : (['api'] as const)) {
		const routes = join(src, `routes/${kind}.ts`);

		const controller = kind === 'web' ? 'WorkPageController' : 'WorkTrackerController';

		patch(
			routes,
			/import \{ ([^}]*) \} from "@getstrata\/framework\/routes";\n/,
			(_line: string, names: string) =>
				`import { ${[...new Set([...names.split(', '), 'get', 'post'])].join(', ')} } from "@getstrata/framework/routes";\nimport { ${controller} } from "../http/controllers/${controller}.ts";\n`,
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
function generateWorkTrackerProject(options: GenerateOptions): Decisions {
	// Refuse before generation acquires the output directory.
	const plan = workTrackerPlan(options);

	generateProject(options);
	addWorkTrackerReference(options.targetDir, plan);

	return plan;
}

export { generateWorkTrackerProject, WORK_TRACKER_ARTIFACTS };
