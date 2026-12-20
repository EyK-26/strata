import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { guardRegressionProfiles, starterJourneyProfiles } from '../helpers/starterJourneyProfiles';

for (const profile of [...starterJourneyProfiles, ...guardRegressionProfiles]) {
	const internal = guardRegressionProfiles.includes(profile);

	test(`${internal ? 'internal guard' : 'starter journey'} ${profile.name}: signup, SMTP verification, reset, replay and credential revocation`, async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, '../../scripts/verify-starter-auth-journey.ts'),
				profile.name,
				...(internal ? ['--internal-guard'] : []),
			],
			{
				cwd: join(import.meta.dir, '../..'),
				// Exercise the encrypted journey even on a host using the stock starter default.
				env: { ...process.env, FEATURE_FIELD_ENCRYPTION: 'false' },
				stdout: 'inherit',
				stderr: 'inherit',
				timeout: 180000,
				killSignal: 'SIGTERM',
			},
		);

		expect(await child.exited).toBe(0);
	}, 190000);
}
