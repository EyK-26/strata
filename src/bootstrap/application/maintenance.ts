import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ResourceSpec } from '@getstrata/core/contracts/application';

function retryAfter(root: string): number | undefined {
	try {
		const directory = join(root, '.strata');

		const folder = lstatSync(directory, { throwIfNoEntry: false });

		if (!folder) {
			return;
		}

		if (!folder.isDirectory()) {
			return 60;
		}

		const file = join(directory, 'maintenance.json');

		const info = lstatSync(file, { throwIfNoEntry: false });

		if (!info) {
			return;
		}

		if (!info.isFile() || info.size > 256) {
			return 60;
		}

		const marker: unknown = JSON.parse(readFileSync(file, 'utf8'));

		const value =
			marker && typeof marker === 'object' && 'retryAfter' in marker ? marker.retryAfter : null;

		return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 86400
			? value
			: 60;
	} catch {
		return 60;
	}
}

type Gate = { retryAfter: number | undefined; close(): void };

/** Poll the operator marker once per second per server, never in the request pipeline. */
export function maintenanceResource(
	root: string,
	schedule = (refresh: () => void) => {
		const timer = setInterval(refresh, 1000);

		timer.unref();

		return () => clearInterval(timer);
	},
): ResourceSpec<Gate> {
	return {
		name: 'http.maintenance',
		open() {
			const gate: Gate = {
				retryAfter: retryAfter(root),
				close: schedule(() => {
					gate.retryAfter = retryAfter(root);
				}),
			};

			return { ok: true, value: gate };
		},
		close(gate) {
			gate.close();
		},
	};
}
