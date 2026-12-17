/**
 * The one way repository tests and scripts start Chromium. A host can point
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH at a browser other than the build the installed
 * Playwright downloads; every launch must honour it, and availability checks must probe
 * the same binary that launch starts (in headless mode Playwright's default is its
 * headless shell, not the full Chromium that chromium.executablePath() names).
 */
import type { Browser, LaunchOptions } from 'playwright';

type Environment = Readonly<Record<string, string | undefined>>;

/** Headless by default; the environment's executable unless the caller names one. */
function chromiumLaunchOptions(options: LaunchOptions, environment: Environment): LaunchOptions {
	const executablePath = environment.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();

	return { headless: true, ...(executablePath ? { executablePath } : {}), ...options };
}

async function launchChromium(
	options: LaunchOptions = {},
	environment: Environment = process.env,
): Promise<Browser> {
	const { chromium } = await import('playwright');

	return await chromium.launch(chromiumLaunchOptions(options, environment));
}

/** Whether launchChromium starts a browser here: it launches the same binary once. */
async function chromiumLaunchable(environment: Environment = process.env): Promise<boolean> {
	let browser: Browser | undefined;

	try {
		browser = await launchChromium({ timeout: 30_000 }, environment);

		return true;
	} catch {
		return false;
	} finally {
		await browser?.close().catch(() => {});
	}
}

export { chromiumLaunchable, chromiumLaunchOptions, launchChromium };
