/**
 * The languages of the application and the one in force: the single owner of that state. A
 * request's language is decided at its entry and travels in its metadata.
 */
import {
	currentRequestMeta,
	requestMetaContext,
	runWithRequestMeta,
} from '../http/requestMetaContext';

import {
	type FrameworkText,
	type Language,
	matchLanguage,
	translate,
	type Values,
} from './translate';

/** What a boot sets. */
interface Languages {
	/** The files of the application; an `en` among them rewords the English texts. */
	readonly files: readonly Language[];
	/** The one language of the application, when it is set as a tag. */
	readonly fixed?: Language;
	/** Present only where the request decides. It never throws. */
	readonly choose?: (request: Request) => Language;
	/** The request headers `choose` may read. */
	readonly vary: readonly string[];
}

interface State extends Languages {
	readonly english: Language;
}

const ENGLISH: Language = Object.freeze({ tag: 'en', messages: Object.freeze({}) });

const NO_VARY: readonly string[] = Object.freeze([]);

// Undefined without language files: then nothing is looked up and no context is opened.
let state: State | undefined;

/** The canonical spelling of a known language tag, such as `pt-BR` for `pt-br`. */
function canonicalLanguageTag(input: string): string | undefined {
	try {
		const tag = Intl.getCanonicalLocales(input)[0];

		// The canonical form is a matter of shape only: `cz` has it too.
		const known = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' });

		return tag && known.of(tag) !== undefined ? tag : undefined;
	} catch {
		return undefined;
	}
}

/** The English of an application with these files. */
function englishOf(files: readonly Language[]): Language {
	return files.find((file) => file.tag === ENGLISH.tag) ?? ENGLISH;
}

/** Replace the languages. Every boot calls it, without arguments when the application has none. */
function setLanguages(next?: Languages): void {
	state = next && Object.freeze({ ...next, english: englishOf(next.files) });
}

/** The language in force, with its messages. */
function currentLanguage(): Language {
	if (!state) {
		return ENGLISH;
	}

	return currentRequestMeta().language ?? state.fixed ?? state.english;
}

/**
 * The language a request is served in, to be kept in its metadata. Undefined where the request
 * does not decide. A SCIM client is a program, so its requests are English.
 */
function requestLanguage(request: Request, scim = false): Language | undefined {
	return scim ? state?.english : state?.choose?.(request);
}

function languageVary(): readonly string[] {
	return state?.vary ?? NO_VARY;
}

/** The tag of the language in force, such as `de`. */
function language(): string {
	return currentLanguage().tag;
}

/** `text` in the language in force, with `values` in its `:name` placeholders. */
function t(text: string, values?: Values): string {
	return translate(currentLanguage().messages, text, values);
}

/**
 * Run `work` in the language of `tag`. Without a file for it: in the one language of the
 * application, else in English.
 */
function withLanguage<T>(tag: string, work: () => T): T {
	if (!state) {
		return work();
	}

	const chosen =
		matchLanguage([...state.files, state.english], tag) ?? state.fixed ?? state.english;

	return runWithRequestMeta({ ...currentRequestMeta(), language: chosen }, work);
}

/** A text of the framework that carries values, made where it arises. */
function frameworkText(text: FrameworkText, values?: Values): string {
	return t(text, values);
}

/**
 * A plain text where it leaves for a visitor: one of the catalogue, or an author's own. Never
 * pass a text that holds user input.
 */
function visitorText(text: string): string {
	return state ? translate(currentLanguage().messages, text) : text;
}

const SIZE_UNITS = ['B', 'KB', 'MB'] as const;

/** A size limit as a visitor reads it, such as `1.9 KB`. Rounded down: it never promises more. */
function byteSize(bytes: number): string {
	const unit = Math.min(
		SIZE_UNITS.length - 1,
		bytes < 1024 ? 0 : Math.floor(Math.log(bytes) / Math.log(1024)),
	);

	const size = Math.floor((bytes / 1024 ** unit) * 10) / 10;

	return `${size.toLocaleString(language(), { useGrouping: false })} ${SIZE_UNITS[unit]}`;
}

function detailText(value: unknown): unknown {
	return typeof value === 'string' ? visitorText(value) : value;
}

/** The field errors of a plain object through `visitorText`; anything else is returned as is. */
function fieldTexts(details: unknown): unknown {
	if (!state || typeof details !== 'object' || details === null) {
		return details;
	}

	const prototype = Object.getPrototypeOf(details);

	if (prototype !== Object.prototype && prototype !== null) {
		return details;
	}

	return Object.fromEntries(
		Object.entries(details).map(([field, value]) => [
			field,
			Array.isArray(value) ? value.map(detailText) : detailText(value),
		]),
	);
}

/** Run work that outlives the request it came from, such as a job, without that language. */
function withoutRequestLanguage<T>(work: () => T): T {
	const meta = requestMetaContext.getStore();

	return meta?.language ? runWithRequestMeta({ ...meta, language: undefined }, work) : work();
}

export type { Languages };
export {
	byteSize,
	canonicalLanguageTag,
	currentLanguage,
	englishOf,
	fieldTexts,
	frameworkText,
	language,
	languageVary,
	requestLanguage,
	setLanguages,
	t,
	visitorText,
	withLanguage,
	withoutRequestLanguage,
};
