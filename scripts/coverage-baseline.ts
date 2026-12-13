import type { PublishedCoverageBaseline } from './published-coverage.ts';
import type { PublishedSourceId } from './source-gate-scope.ts';

export const COVERAGE_EXEMPT_FILES = ['src/testing/webViewSmoke.ts'] as const;

export const COVERAGE_EXEMPT_LIMIT = 1;

export const COVERAGE_EXEMPT_SET: ReadonlySet<string> = new Set(COVERAGE_EXEMPT_FILES);

/** Measured debt by runtime source file. Unlisted files must reach 100%. */
export const PUBLISHED_COVERAGE_BASELINES: Readonly<
	Record<PublishedSourceId, PublishedCoverageBaseline>
> = {
	cli: {},
	starter: {},
};
