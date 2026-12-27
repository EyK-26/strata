import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * A new application directory holding these files of `resources/js`, inside the repository so that
 * its pages resolve React and the framework. The caller removes it.
 */
export async function pageRoot(files: Readonly<Record<string, string>>): Promise<string> {
	const parent = join(import.meta.dir, '../../node_modules/.cache');

	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(join(parent, 'strata-pages-'));

	for (const [name, source] of Object.entries(files)) {
		const file = join(root, 'resources/js', name);

		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, source);
	}

	return root;
}

/** The account pages an application needs once it has accounts and pages. */
export const ACCOUNT_PAGE_FILES: Readonly<Record<string, string>> = Object.fromEntries(
	[
		'login',
		'register',
		'forgot-password',
		'reset-password',
		'account',
		'members',
		'invitation',
		'verify-email',
		'mfa-challenge',
		'mfa-setup',
		'confirm-password',
	].map((name) => [`pages/auth/${name}.tsx`, 'export default function Page() { return null; }\n']),
);
