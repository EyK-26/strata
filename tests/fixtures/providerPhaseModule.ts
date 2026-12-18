/**
 * A module copied into a generated app as `src/modules/phase-probe/index.ts`. Its provider
 * registers one cleanup in the phase `phaseProbe.phase` names; boots that name none skip it.
 */
import type { AppModule } from '@getstrata/bootstrap/contracts';

export const phaseProbe: {
	phase: 'drain' | 'flush' | undefined;
	order: string[];
	admissionError: unknown;
} = { phase: undefined, order: [], admissionError: undefined };

const module: AppModule = {
	name: 'phase-probe',
	providers: [
		{
			name: 'qualification.phase-admission',
			register({ onCleanup }) {
				const phase = phaseProbe.phase;

				if (phase === undefined) {
					return;
				}

				onCleanup(() => {
					phaseProbe.order.push(phase);

					try {
						onCleanup(() => {
							phaseProbe.order.push('stranded');
						}, phase);
					} catch (error) {
						phaseProbe.admissionError = error;
					}

					if (phase === 'drain') {
						onCleanup(() => {
							phaseProbe.order.push('later-flush');
						}, 'flush');
						onCleanup(() => {
							phaseProbe.order.push('close');
						});
					}
				}, phase);
			},
		},
	],
};

export default module;
