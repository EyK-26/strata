import { createHash } from 'node:crypto';

import { compileStarterFeatures } from '../../packages/strata-starter/src/featurePlan.ts';
import * as auth from '../../packages/strata-starter/src/renderAuth.ts';
import { renderAuthHttp } from '../../packages/strata-starter/src/renderAuthFlows.ts';
import { renderHttpFiles } from '../../packages/strata-starter/src/renderHttp.ts';

import { fixtureLayers, parseFixtureArgs } from './starterFixture.ts';

/**
 * The HTTP boundaries of rendered sources: guarded handlers and their effective policies,
 * counted by kind. Sources that wrap a handler outside `kernel.route` are rejected.
 */
export function httpBoundaries(source: string): Record<string, number> {
	if (/\bkernel\.wrap\w*\(/.test(source)) {
		throw new Error('Rendered HTTP sources must guard handlers with kernel.route.');
	}

	const calls = source.match(/\bkernel\.route\s*\(/g) ?? [];

	const policies =
		source.match(
			/\b(?:identity|passwordConfirm|signed|admin):\s*true|\bworkspace:\s*["']account["']|\btoken:\s*["']identity["']|\bability:\s*["'][\w:.-]+["']|\bsigned:\s*\[["'][^"'\]]+["']\]|\bcsrf:\s*["']exempt["']|\b(?:auth|surface|throttle):\s*["'](?:guest|required|verified|public-read|web|api|login|register)["']|\bkernel\.scimThrottle\(/g,
		) ?? [];

	const counts: Record<string, number> = {};

	for (const entry of [...calls, ...policies].map((value) => value.replace(/\s+/g, '')).sort()) {
		counts[entry] = (counts[entry] ?? 0) + 1;
	}

	return counts;
}

/** Every auth artifact the starter renders for a profile, hashed without normalization. */
export function canonicalAuthArtifacts(args: readonly string[]) {
	const plan = () => compileStarterFeatures(fixtureLayers(parseFixtureArgs([...args])));

	const http = renderAuthHttp(plan());

	const artifacts = {
		directory: auth.renderAuthDirectory(plan()),
		provider: auth.renderAuthProvider(plan()),
		site: auth.renderSiteModule(plan()),
		apiController: http.files['http/controllers/AuthController.ts'] ?? '',
		webController: http.files['http/controllers/AuthWebController.ts'] ?? '',
		apiRoutes: http.api?.source ?? '',
		webRoutes: http.web?.source ?? '',
	};

	return {
		hashes: Object.fromEntries(
			Object.entries(artifacts).map(([artifact, source]) => [
				artifact,
				createHash('sha256').update(source).digest('hex'),
			]),
		),
		boundaries: httpBoundaries(Object.values(renderHttpFiles(plan())).join('\n')),
	};
}

/** Boundary counts as a fixture stores them. */
export function boundaryCounts(value: object): Record<string, number> {
	const counts: Record<string, number> = {};

	for (const [key, count] of Object.entries(value)) {
		if (typeof count !== 'number') {
			throw new TypeError(`Boundary count for ${key} must be a number.`);
		}

		counts[key] = count;
	}

	return counts;
}
