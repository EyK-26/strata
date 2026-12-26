#!/usr/bin/env bun
/**
 * CI gate for the import rules in `scripts/import-rules.ts`, over `.ts` and `.tsx` source,
 * dynamic `import()` and type-only imports included:
 * - framework source, the starter and the tests use granular subpaths, never the root
 *   `@getstrata/core` entry (outside the public API) or the database/HTTP barrels;
 * - an application generated from each example profile (server source, React pages and tests)
 *   reaches the framework only through @getstrata/framework, never core, bootstrap or checkout paths.
 * A missing or empty scan root fails the gate.
 */
import { join } from 'node:path';

import { createGeneratedSourceApps } from '../tests/helpers/generatedSourceApps.ts';

import {
	checkImportRules,
	formatViolation,
	GENERATED_APP_SCOPES,
	type ImportViolation,
	REPOSITORY_SCOPES,
} from './import-rules.ts';

const repository = join(import.meta.dir, '..');

const violations: ImportViolation[] = [];

const checked = await checkImportRules(repository, REPOSITORY_SCOPES);

violations.push(...checked.violations);
let scanned = checked.scanned;

const fixtures = createGeneratedSourceApps();

try {
	for (const [profile, app] of Object.entries({
		rls: fixtures.rls,
		hobby: fixtures.hobby,
		team: fixtures.team,
	})) {
		const generated = await checkImportRules(app, GENERATED_APP_SCOPES);

		scanned += generated.scanned;
		violations.push(
			...generated.violations.map((violation) => ({
				...violation,
				file: `<generated ${profile}>/${violation.file}`,
			})),
		);
	}
} finally {
	fixtures.close();
}

if (violations.length > 0) {
	console.error(`Import rules failed:\n${violations.map(formatViolation).join('\n')}`);
	process.exit(1);
}

console.log(
	`Import rules passed (${scanned} files: framework, starter, tests and three generated profiles).`,
);
