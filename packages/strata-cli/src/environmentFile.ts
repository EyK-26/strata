import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Settings whose example value is a placeholder: each developer gets a private one. */
const PRIVATE_KEYS = new Set([
	'SESSION_SECRET',
	'CSRF_SECRET',
	'SIGNED_URL_SECRET',
	'TOKEN_HASH_PEPPER',
	'OAUTH_STATE_SECRET',
	'METRICS_TOKEN',
	'SCIM_BEARER_TOKEN',
]);

const SETTING = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=.*$/gm;

/** The line for `key`: a fresh private value, or the example line unchanged. */
function freshLine(line: string, key: string): string {
	if (key === 'KMS_ENCRYPTION_KEYRING') {
		// Unquoted: Docker --env-file keeps quotes literally, and compact JSON holds no
		// whitespace, # or $ that dotenv would treat differently.
		return `${key}=${JSON.stringify({
			version: 2,
			activeKeyId: 'local',
			encryptionKeys: { local: randomBytes(32).toString('hex') },
			lookupKey: randomBytes(32).toString('hex'),
		})}`;
	}

	return PRIVATE_KEYS.has(key) ? `${key}=${randomBytes(32).toString('hex')}` : line;
}

/** `.env.example` content with every placeholder secret and the keyring replaced by fresh values. */
function withFreshSecrets(example: string): string {
	return example.replace(SETTING, freshLine);
}

/** The keys that `content` sets, ignoring comments. */
function settingKeys(content: string): Set<string> {
	const keys = new Set<string>();

	for (const match of content.matchAll(SETTING)) {
		const key = match[1] ?? '';

		if (keys.has(key)) {
			throw new Error(`Duplicate environment setting: ${key}`);
		}

		keys.add(key);
	}

	return keys;
}

/**
 * Create `.env` from `.env.example` with fresh secrets, or append the settings `.env` lacks
 * (only those in `only`, when given). Never changes a line that `.env` already has. Returns the
 * keys it wrote.
 */
function initEnvironmentFile(
	root: string,
	only?: ReadonlySet<string>,
): { created: boolean; added: string[] } {
	const examplePath = join(root, '.env.example');

	if (!existsSync(examplePath)) {
		throw new Error(`No .env.example in ${root}. Run env:init from the application root.`);
	}

	const example = readFileSync(examplePath, 'utf8');

	const target = join(root, '.env');

	if (!existsSync(target)) {
		const added = [...settingKeys(example)];

		const content = withFreshSecrets(example);

		// wx: a .env created meanwhile is never replaced.
		writeFileSync(target, content, { flag: 'wx', mode: 0o600 });

		return { created: true, added };
	}

	const current = readFileSync(target, 'utf8');

	const { addition, added } = environmentAddition(example, current, only);

	if (addition) {
		appendFileSync(target, addition);
	}

	return { created: false, added };
}

/** Build the change without touching disk so installers can stage it with their files. */
export function environmentAddition(example: string, current: string, only?: ReadonlySet<string>) {
	settingKeys(example);

	const present = settingKeys(current);

	const missing = Array.from(example.matchAll(SETTING), (match) => ({
		line: match[0],
		key: match[1] ?? '',
	})).filter(({ key }) => !present.has(key) && (only === undefined || only.has(key)));

	const lines = missing.map(({ line, key }) => freshLine(line, key));

	const prefix = current === '' || current.endsWith('\n') ? '' : '\n';

	const addition = lines.length ? `${prefix}# Added from .env.example\n${lines.join('\n')}\n` : '';

	return { addition, added: missing.map(({ key }) => key) };
}

/** `bun strata env:init`: a working local .env for a fresh clone, without touching existing keys. */
function envInitCommand(root: string, args: readonly string[]): void {
	if (args.length > 0) {
		throw new Error('env:init takes no arguments.');
	}

	const { created, added } = initEnvironmentFile(root);

	console.log(
		created
			? 'Created .env from .env.example with fresh local secrets. Production needs its own values.'
			: added.length > 0
				? `Added to .env from .env.example: ${added.join(', ')}. Existing settings were left unchanged.`
				: '.env already sets every key in .env.example; nothing changed.',
	);
}

export { envInitCommand, initEnvironmentFile, settingKeys, withFreshSecrets };
