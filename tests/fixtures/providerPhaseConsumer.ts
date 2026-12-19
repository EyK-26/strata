/** Drives the generated app's `phase-probe` module provider through its installed context phases. */
import assert from 'node:assert/strict';

import type { InitializedAppContext } from '@getstrata/bootstrap';
import type { Application } from '@getstrata/core/contracts/application';

// These URLs resolve only after copying into the generated app, whose own createApp discovers
// the probe module from src/modules.
const application: {
	createApp(options: {
		migrate: false;
	}): Promise<{ context: InitializedAppContext; application: Application }>;
} = await import(new URL('../bootstrap/createApp.ts', import.meta.url).href);

const {
	phaseProbe,
}: {
	phaseProbe: { phase: 'drain' | 'flush' | undefined; order: string[]; admissionError: unknown };
} = await import(new URL('../modules/phase-probe/index.ts', import.meta.url).href);

for (const phase of ['drain', 'flush'] as const) {
	Object.assign(phaseProbe, { phase, order: [], admissionError: undefined });
	const { context, application: owner } = await application.createApp({ migrate: false });

	try {
		await context[phase]();
		assert.deepEqual(phaseProbe.order, [phase]);
		assert.ok(
			phaseProbe.admissionError instanceof Error,
			`${phase} admitted stranded cleanup work`,
		);
		assert.equal(
			phaseProbe.admissionError.message,
			'Cannot register cleanup after its phase started.',
		);
		await context[phase]();
		assert.deepEqual(phaseProbe.order, [phase]);
		await context.dispose();
		assert.deepEqual(
			phaseProbe.order,
			phase === 'drain' ? ['drain', 'later-flush', 'close'] : ['flush'],
		);
	} finally {
		assert.equal((await owner.stop({ reason: 'QUALIFICATION_DONE' })).successful, true);
	}
}

console.log(
	'PASS installed module provider phase admission, idempotence and later-phase registration',
);
