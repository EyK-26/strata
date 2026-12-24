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

// Match Bun's assignment boundaries. node:util parseEnv returns values, so it loses duplicate
// keys and the original source spans we need for appending settings without rewriting them.
const SETTING =
	/(?:^|(?<=[\r\n]))[ \t\v\f]*(?:export[ \t\v\f\r\n]+)?([\w.-]+)[ \t\v\f\r\n]*(?:=|:[ \t\v\f\r\n])/g;

const QUOTED_VALUE =
	/[ \t\v\f\r\n]*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`)/y;

const LINE_TAIL = /[^\r\n]*/y;

interface EnvironmentSetting {
	start: number;
	end: number;
	comment: string;
}

function environmentSettings(content: string): Map<string, EnvironmentSetting> {
	const source = content.replace(/^\uFEFF/, '');

	const offset = content.length - source.length;

	const settings = new Map<string, EnvironmentSetting>();

	const assignments = new RegExp(SETTING);

	for (let match = assignments.exec(source); match; match = assignments.exec(source)) {
		const key = match[1] ?? '';

		if (settings.has(key)) {
			throw new Error(`Duplicate environment setting: ${key}`);
		}

		QUOTED_VALUE.lastIndex = assignments.lastIndex;
		LINE_TAIL.lastIndex = QUOTED_VALUE.test(source)
			? QUOTED_VALUE.lastIndex
			: assignments.lastIndex;
		const tail = LINE_TAIL.exec(source)?.[0] ?? '';

		const commentAt = tail.indexOf('#');

		const comment = commentAt === -1 ? '' : tail.slice(commentAt);

		assignments.lastIndex = LINE_TAIL.lastIndex;
		settings.set(key, {
			start: offset + match.index,
			end: offset + assignments.lastIndex,
			comment,
		});
	}

	return settings;
}

/** Use a fresh private value where needed and otherwise copy the full original assignment. */
function freshSetting(
	example: string,
	key: string,
	{ start, end, comment }: EnvironmentSetting,
): string {
	// Docker --env-file treats inline comments as part of the value. Keep them on their own line.
	const note = comment ? `${comment}${example.includes('\r\n') ? '\r\n' : '\n'}` : '';

	if (key === 'KMS_ENCRYPTION_KEYRING') {
		// Unquoted: Docker --env-file keeps quotes literally, and compact JSON holds no
		// whitespace, # or $ that dotenv would treat differently.
		return `${note}${key}=${JSON.stringify({
			version: 2,
			activeKeyId: 'local',
			encryptionKeys: { local: randomBytes(32).toString('hex') },
			lookupKey: randomBytes(32).toString('hex'),
		})}`;
	}

	return PRIVATE_KEYS.has(key)
		? `${note}${key}=${randomBytes(32).toString('hex')}`
		: example.slice(start, end);
}

/** `.env.example` content with every placeholder secret and the keyring replaced by fresh values. */
function withFreshSecrets(example: string): string {
	return renderFreshEnvironment(example, environmentSettings(example));
}

function renderFreshEnvironment(
	example: string,
	settings: ReadonlyMap<string, EnvironmentSetting>,
): string {
	let content = '';

	let end = 0;

	for (const [key, setting] of settings) {
		content += example.slice(end, setting.start) + freshSetting(example, key, setting);
		end = setting.end;
	}

	return content + example.slice(end);
}

/** The keys that `content` sets, ignoring comments. */
function settingKeys(content: string): Set<string> {
	return new Set(environmentSettings(content).keys());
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
		const settings = environmentSettings(example);

		const content = renderFreshEnvironment(example, settings);

		// wx: a .env created meanwhile is never replaced.
		writeFileSync(target, content, { flag: 'wx', mode: 0o600 });

		return { created: true, added: [...settings.keys()] };
	}

	const current = readFileSync(target, 'utf8');

	const { addition, added } = environmentAddition(example, current, only);

	if (addition) {
		appendFileSync(target, addition);
	}

	return { created: false, added };
}

/** Each setting of `content` with its value, without quotes or comments. */
export function settingValues(content: string): Map<string, string> {
	return new Map(
		[...environmentSettings(content)].map(([key, { start, end, comment }]) => {
			const assignment = content.slice(start, end);

			const value = assignment.slice(
				assignment.search(/[=:]/) + 1,
				assignment.length - comment.length,
			);

			return [key, value.trim().replace(/^(['"`])(.*)\1$/s, '$2')];
		}),
	);
}

/**
 * What `.env.example` content lacks of `lines`: the settings it does not have, with their
 * comments. Existing lines are never changed.
 */
export function exampleAddition(current: string, lines: readonly string[]): string {
	const present = settingKeys(current);

	const wanted = lines.filter((line) => {
		const [key] = settingKeys(line);

		return key === undefined ? !current.includes(line) : !present.has(key);
	});

	if (!wanted.some((line) => settingKeys(line).size > 0)) {
		return '';
	}

	const eol = current.includes('\r\n') ? '\r\n' : '\n';

	const prefix = current === '' || current.endsWith('\n') ? '' : eol;

	return `${prefix}${wanted.join(eol)}${eol}`;
}

/** What a local environment file lacks of the example, with fresh values for private keys. */
export function environmentAddition(example: string, current: string, only?: ReadonlySet<string>) {
	const present = settingKeys(current);

	const missing = [...environmentSettings(example)].filter(
		([key]) => !present.has(key) && (only === undefined || only.has(key)),
	);

	const lines = missing.map(([key, setting]) => freshSetting(example, key, setting));

	const eol = current.includes('\r\n') ? '\r\n' : '\n';

	const prefix = current === '' || current.endsWith('\n') ? '' : eol;

	const addition = lines.length
		? `${prefix}# Added from .env.example${eol}${lines.join(eol)}${eol}`
		: '';

	return { addition, added: missing.map(([key]) => key) };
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
