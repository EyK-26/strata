import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { chromiumLaunchable, chromiumLaunchOptions } from '../../scripts/playwright-chromium';

const ROOT = join(import.meta.dir, '../..');

test('launch options honour PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH and stay headless', () => {
	expect(chromiumLaunchOptions({}, {})).toEqual({ headless: true });
	expect(chromiumLaunchOptions({}, { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: '  ' })).toEqual({
		headless: true,
	});
	expect(
		chromiumLaunchOptions(
			{ timeout: 5, args: ['--no-sandbox'] },
			{ PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: ' /opt/chrome ' },
		),
	).toEqual({ headless: true, executablePath: '/opt/chrome', timeout: 5, args: ['--no-sandbox'] });
	expect(
		chromiumLaunchOptions(
			{ executablePath: '/explicit', headless: false },
			{ PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: '/opt/chrome' },
		),
	).toEqual({ headless: false, executablePath: '/explicit' });
});

test('availability launches the configured binary, so a missing one is unavailable', async () => {
	expect(
		await chromiumLaunchable({
			PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: join(ROOT, 'missing-chromium-for-test'),
		}),
	).toBe(false);
});

test('tests and scripts start Chromium only through launchChromium', async () => {
	const offenders: string[] = [];

	for (const pattern of ['tests/**/*.ts', 'scripts/**/*.ts']) {
		for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
			if (
				file === 'scripts/playwright-chromium.ts' ||
				file === 'tests/tooling/playwrightChromium.test.ts'
			) {
				continue;
			}

			const source = await Bun.file(join(ROOT, file)).text();

			if (/\b(?:chromium|firefox|webkit)\s*\.\s*(?:launch\w*|executablePath)\s*\(/.test(source)) {
				offenders.push(file);
			}
		}
	}

	expect(offenders).toEqual([]);
});
