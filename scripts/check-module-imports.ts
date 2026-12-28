#!/usr/bin/env bun
/**
 * CI gate for the import rules in `scripts/import-rules.ts`, over `.ts` and `.tsx` source,
 * dynamic `import()` and type-only imports included:
 * - each framework layer imports relatively inside itself and by `#` alias only the layers below
 *   it (core, bootstrap, then the command line and the public files, then the generator);
 * - only core/database, core/workspace and core/events/outbox import the ORM's internals;
 * - no runtime import in `src` leads back to the module it started from;
 * - an application generated from each example profile (server source, React pages and tests)
 *   reaches the framework only through @getstrata/framework/<area>.
 * A missing or empty scan root fails the gate.
 */
import { join } from 'node:path';

import { createGeneratedSourceApps } from '../tests/helpers/generatedSourceApps.ts';

import {
	checkImportRules,
	formatViolation,
	GENERATED_APP_SCOPES,
	importCycle,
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

const cycle = await importCycle(repository, 'src');

if (cycle) {
	console.error(`Runtime import cycle:\n  ${cycle.join('\n  -> ')}`);
	process.exit(1);
}

console.log(
	`Import rules passed (${scanned} files: framework layers and three generated profiles).`,
);
