import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { renderAuthHttp } from '../../../packages/strata-starter/src/renderAuthFlows.ts';
import baselines from '../../fixtures/scaffolds/auth-rendering-canonical.sha256.json';
import profiles from '../../fixtures/scaffolds/auth-rendering-profiles.json';
import { boundaryCounts, canonicalAuthArtifacts } from '../../helpers/authRenderingCanonical.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

// Hash the complete emitted artifact without normalization.
for (const { name, args, hashes, boundaries } of baselines) {
	test(`auth rendering matches canonical full artifacts: ${name}`, () => {
		expect(canonicalAuthArtifacts(args)).toEqual({
			hashes,
			boundaries: boundaryCounts(boundaries),
		});
	});
}

test('canonical auth artifact inventory covers the 18 supported profiles', () => {
	expect(baselines).toHaveLength(18);
	expect(baselines.map(({ name, args }) => ({ name, args }))).toEqual(profiles);
});

test('generated auth controllers keep core auth behavior in bootstrap', () => {
	for (const { name, args } of baselines) {
		const { files } = renderAuthHttp(compileStarterFeatures(fixtureLayers(parseFixtureArgs(args))));

		for (const [path, source] of Object.entries(files)) {
			// Transactions, locks, hashing, tokens and mail belong to the workflows.
			expect(source, `${name} ${path}`).not.toMatch(
				/\b(?:hashPassword|verifyPassword|runAuthWrite|runAuthTransaction|credentialAdmission|isUniqueConstraintError|consumeOneTimeToken|generateOneTimeToken|recordAuthEvent\w*)\(|\.database\.|\bmodel\(|\bmail\.send\(/,
			);
			expect(source, `${name} ${path}`).toMatch(/extends Account(?:Api|Web)Controller/);
			expect(source.split('\n').length, `${name} ${path}`).toBeLessThan(20);
		}
	}
});
