/** How the application's `language` setting and a request's headers choose a language. */
import { CookieJar, type CookieJarOptions } from '#core/http/cookieJar';
import { englishOf, setLanguages } from '#core/language/language';
import { type Language, matchLanguage } from '#core/language/translate';
import type { LogWriter } from '#core/logging/logger';

import { bootRefusal } from './bootRefusal';

/**
 * One language, always, as its tag; or a function of the request, asked for each one. The
 * function is synchronous, and `undefined` leaves the choice to `Accept-Language`. It runs before
 * the database is asked, so it reads unsigned cookies only.
 */
type LanguageSetting =
	| string
	| ((input: {
			readonly request: Request;
			readonly cookies: {
				get(name: string, options: { readonly signed: false }): string | undefined;
			};
	  }) => string | undefined);

/** Enough for any browser; what follows is not read. */
const ACCEPTED_LIMIT = 20;

const ACCEPTED =
	/^\s*([a-z]{1,8}(?:-[a-z\d]{1,8})*)\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*)?$/i;

/** The tags of `Accept-Language`, the preferred first; refused and malformed ones are left out. */
function acceptedTags(header: string | null): string[] {
	if (!header) {
		return [];
	}

	return header
		.split(',', ACCEPTED_LIMIT)
		.flatMap((entry) => {
			const match = ACCEPTED.exec(entry);

			const quality = Number(match?.[2] ?? 1);

			return match?.[1] && quality > 0 ? [{ tag: match[1], quality }] : [];
		})
		.sort((left, right) => right.quality - left.quality)
		.map(({ tag }) => tag);
}

interface InstallLanguagesOptions {
	readonly files: readonly Language[];
	readonly setting: LanguageSetting | undefined;
	readonly cookies: CookieJarOptions;
	readonly logger: LogWriter;
}

/** Set the languages of this process from what a boot found. */
function installLanguages({ files, setting, cookies, logger }: InstallLanguagesOptions): void {
	const english = englishOf(files);

	const available = [...files.filter((file) => file !== english), english];

	const fixed =
		typeof setting === 'string' ? available.find((file) => file.tag === setting) : undefined;

	if (typeof setting === 'string' && !fixed) {
		throw bootRefusal(
			`language is ${JSON.stringify(setting)}, but there is no src/lang/${setting}.ts.`,
		);
	}

	if (files.length === 0) {
		setLanguages();

		return;
	}

	// One language to choose from needs no choosing.
	if (fixed || available.length === 1) {
		setLanguages({ files, fixed, vary: [] });

		return;
	}

	const asked = typeof setting === 'function' ? setting : undefined;

	const failed = (error: unknown) => logger.error('The language setting failed', { error });

	/** The language the setting names; what it throws or returns otherwise counts as nothing. */
	const fromSetting = (request: Request): Language | undefined => {
		try {
			const tag: unknown = asked?.({
				request,
				cookies: {
					get: (name) => new CookieJar(request, cookies, '').get(name, { signed: false }),
				},
			});

			// A promise counts as absent; its rejection must still be handled.
			if (tag instanceof Promise) {
				tag.catch(failed);
			}

			return typeof tag === 'string' ? matchLanguage(available, tag) : undefined;
		} catch (error) {
			failed(error);

			return undefined;
		}
	};

	const fromHeader = (request: Request): Language | undefined => {
		for (const tag of acceptedTags(request.headers.get('accept-language'))) {
			const found = matchLanguage(available, tag);

			if (found) {
				return found;
			}
		}

		return undefined;
	};

	setLanguages({
		files,
		choose: (request) => fromSetting(request) ?? fromHeader(request) ?? english,
		vary: Object.freeze(asked ? ['Accept-Language', 'Cookie'] : ['Accept-Language']),
	});
}

export type { LanguageSetting };
export { installLanguages };
