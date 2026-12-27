/** Looking a text up. Pure, and part of the browser graph: it imports the catalogue's type only. */
import type { FRAMEWORK_TEXTS } from './catalogue';

type FrameworkText = (typeof FRAMEWORK_TEXTS)[number];

/** What a language file exports: every framework text, and any of the application's own. */
type Messages = Readonly<Record<FrameworkText, string>> & Readonly<Record<string, string>>;

/** What fills the `:name` placeholders of a text. */
type Values = Readonly<Record<string, string | number>>;

interface Language {
	readonly tag: string;
	readonly messages: Readonly<Record<string, string>>;
}

/** A placeholder ends at the first character that is no letter, digit or underscore. */
const PLACEHOLDER = /:([A-Za-z]\w*)/g;

/** The message for `text`, or `text` itself, with its placeholders filled in one pass. */
function translate(messages: Language['messages'], text: string, values?: Values): string {
	// Own keys only: `constructor` is a text like any other.
	const found = (Object.hasOwn(messages, text) ? messages[text] : undefined) ?? text;

	return values
		? found.replace(PLACEHOLDER, (placeholder, name: string) =>
				Object.hasOwn(values, name) ? String(values[name]) : placeholder,
			)
		: found;
}

/** No useful tag is longer. A request chooses the tag, and every subtag costs a look at each file. */
const TAG_LIMIT = 35;

/** The language of `tag`, or of the nearest shorter one: `de-AT` finds `de`, never the reverse. */
function matchLanguage(languages: readonly Language[], tag: string): Language | undefined {
	for (
		let wanted = tag.slice(0, TAG_LIMIT).toLowerCase();
		wanted;
		wanted = wanted.slice(0, Math.max(0, wanted.lastIndexOf('-')))
	) {
		const found = languages.find((language) => language.tag.toLowerCase() === wanted);

		if (found) {
			return found;
		}
	}

	return undefined;
}

export type { FrameworkText, Language, Messages, Values };
export { matchLanguage, PLACEHOLDER, translate };
