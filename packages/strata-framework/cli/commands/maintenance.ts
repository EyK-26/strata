/** `bun strata down` and `up`: the marker file that puts this host into maintenance mode. */
import { linkSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CommandInput, StrataAppConfig } from '../types.ts';

function set(root: string, retry: number | undefined): void {
	const enable = retry !== undefined;

	const directory = join(root, '.strata');

	mkdirSync(directory, { recursive: true });

	if (!lstatSync(directory).isDirectory()) {
		throw new Error('Expected .strata to be a directory, not a symbolic link.');
	}

	const marker = join(directory, 'maintenance.json');

	const current = lstatSync(marker, { throwIfNoEntry: false });

	if (current && !current.isFile()) {
		throw new Error('Expected a regular maintenance marker.');
	}

	if (enable && !current) {
		// A reader must never see a partially written marker. Never replace another operator's file.
		const temp = join(directory, crypto.randomUUID());

		writeFileSync(temp, JSON.stringify({ retryAfter: retry }), { flag: 'wx', mode: 0o600 });
		try {
			linkSync(temp, marker);
		} finally {
			unlinkSync(temp);
		}
	} else if (!enable && current) {
		unlinkSync(marker);
	}

	console.log(`Maintenance mode ${enable ? 'enabled' : 'disabled'}.`);
}

function down(app: StrataAppConfig, { options }: CommandInput): void {
	const retry = String(options.retry);

	if (!/^[1-9]\d*$/.test(retry) || Number(retry) > 86400) {
		throw new Error('--retry must be an integer from 1 to 86400 seconds.');
	}

	set(app.root, Number(retry));
}

function up(app: StrataAppConfig): void {
	set(app.root, undefined);
}

export { down, up };
