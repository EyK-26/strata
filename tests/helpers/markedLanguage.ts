/**
 * The test language: every catalogue text marked, so that a text left English, or looked up
 * twice, shows in an assertion. It is German (`de`) to the framework.
 */
import { afterEach, beforeEach, expect } from 'bun:test';

import { FIELD_NAMES, FRAMEWORK_TEXTS } from '#core/language/catalogue';
import { setLanguages } from '#core/language/language';
import type { Language } from '#core/language/translate';

/** Field names are marked apart, as they stand inside other texts. */
const fieldNames: ReadonlySet<string> = new Set(FIELD_NAMES);

/** Register it in an application with `register: { languages: [markedLanguage] }`. */
export const markedLanguage: Language = Object.freeze({
	tag: 'de',
	messages: Object.freeze(
		Object.fromEntries(
			FRAMEWORK_TEXTS.flatMap((text): [string, string][] =>
				fieldNames.has(text)
					? [[text, `<<${text}>>`]]
					: [
							[text, `[[${text}]]`],
							// A marked text looked up again is marked again.
							[`[[${text}]]`, `[[[[${text}]]]]`],
						],
			),
		),
	),
});

/** Speak the test language in every test of the file or `describe` block that calls this. */
export function useMarkedLanguage(): void {
	beforeEach(() => setLanguages({ files: [markedLanguage], fixed: markedLanguage, vary: [] }));
	afterEach(() => setLanguages());
}

/** `message` went through the language exactly once. */
export function expectMarked(message: unknown): void {
	expect(message).toStartWith('[[');
	expect(message).toEndWith(']]');
	expect(message).not.toContain('[[[[');
}
