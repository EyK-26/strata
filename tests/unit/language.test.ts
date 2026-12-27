import { afterEach, describe, expect, test } from 'bun:test';

import { createCsrfLifecycle } from '#core/http/csrfMiddleware';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import { FRAMEWORK_TEXTS } from '#core/language/catalogue';
import {
	byteSize,
	currentLanguage,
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
} from '#core/language/language';
import { type Language, matchLanguage, translate } from '#core/language/translate';

import { expectMarked, markedLanguage, useMarkedLanguage } from '../helpers/markedLanguage';

const german: Language = {
	tag: 'de',
	messages: { Home: 'Start', 'Order :number': 'Bestellung :number' },
};

const austrian: Language = { tag: 'de-AT', messages: { Home: 'Hoam' } };

const czech: Language = { tag: 'cs', messages: { Home: 'Domů' } };

const request = new Request('https://example.test/');

afterEach(() => setLanguages());

test('a size limit is written for a visitor, never rounded up', () => {
	expect([0, 512, 2000, 100_000, 2 * 1024 * 1024, 5_000_000].map(byteSize)).toEqual([
		'0 B',
		'512 B',
		'1.9 KB',
		'97.6 KB',
		'2 MB',
		'4.7 MB',
	]);
	setLanguages({ files: [german], fixed: german, vary: [] });
	expect(byteSize(2000)).toBe('1,9 KB');
});

describe('translate', () => {
	test('fills the placeholders in one pass, so a value is never filled again', () => {
		expect(
			translate({}, ':field must be at least :min', { field: ':min', min: 3, other: 'x' }),
		).toBe(':min must be at least 3');
	});

	test('keeps a placeholder without a value, and a text without values as it is', () => {
		expect(translate({}, 'at :time', {})).toBe('at :time');
		expect(translate({}, 'at :time')).toBe('at :time');
		expect(translate({}, ':daysTage :days', { days: 2 })).toBe(':daysTage 2');
	});

	test('an unknown text is itself, and only own keys are texts', () => {
		expect(translate(german.messages, 'constructor')).toBe('constructor');
		expect(translate(german.messages, 'toString', { toString: 1 })).toBe('toString');
		expect(translate(german.messages, ':constructor', {})).toBe(':constructor');
		expect(translate(german.messages, 'Order :number', { number: 7 })).toBe('Bestellung 7');
	});
});

describe('matchLanguage', () => {
	test('drops subtags of the wanted tag until a file fits, whatever the case', () => {
		expect(matchLanguage([german], 'de-AT')).toBe(german);
		expect(matchLanguage([german], 'DE-Latn-CH')).toBe(german);
		expect(matchLanguage([german, austrian], 'de-at')).toBe(austrian);
		expect(matchLanguage([austrian], 'de')).toBeUndefined();
		expect(matchLanguage([german], 'fr')).toBeUndefined();
		expect(matchLanguage([german], '')).toBeUndefined();
	});

	test('reads no more of a long tag than a language tag can be', () => {
		let reads = 0;

		const counted: Language = {
			get tag() {
				reads++;

				return 'de';
			},
			messages: {},
		};

		expect(matchLanguage([counted], 'a-'.repeat(8000))).toBeUndefined();
		expect(reads).toBeLessThanOrEqual(18);
		expect(matchLanguage([counted], `de-${'a-'.repeat(8000)}`)).toBe(counted);
	});
});

describe('without language files', () => {
	test('everything is English, and nothing is opened or looked up', () => {
		const details = { name: ['Home'] };

		expect(language()).toBe('en');
		expect(t('Order :number', { number: 7 })).toBe('Order 7');
		expect(visitorText('Home')).toBe('Home');
		expect(frameworkText('":field" is required.', { field: 'email' })).toBe('"email" is required.');
		expect(fieldTexts(details)).toBe(details);
		expect(languageVary()).toEqual([]);
		expect(requestLanguage(request)).toBeUndefined();
		expect(requestLanguage(request, true)).toBeUndefined();
		withLanguage('de', () => {
			expect(currentRequestMeta()).toEqual({ ipAddress: null, userAgent: null });
			expect(language()).toBe('en');
		});
	});
});

describe('the language in force', () => {
	const install = (fixed?: Language) =>
		setLanguages({ files: [german, czech], fixed, vary: ['Accept-Language'] });

	test('is the fixed one, else English', () => {
		install();
		expect(language()).toBe('en');
		expect(t('Home')).toBe('Home');
		install(german);
		expect(language()).toBe('de');
		expect(t('Home')).toBe('Start');
		expect(currentLanguage()).toBe(german);
		expect(visitorText('Home')).toBe('Start');
		expect(languageVary()).toEqual(['Accept-Language']);
	});

	test('is the one of the request where its metadata holds one', () => {
		install(german);
		runWithRequestMeta({ ipAddress: null, userAgent: null, language: czech }, () => {
			expect(t('Home')).toBe('Domů');
		});
	});

	test('withLanguage nests, matches the tag and takes an unknown one for English', async () => {
		install();
		await withLanguage('de-AT', async () => {
			expect(language()).toBe('de');
			withLanguage('cs', () => expect(t('Home')).toBe('Domů'));
			await Promise.resolve();
			expect(t('Home')).toBe('Start');
			expect(withLanguage('fr', () => [language(), t('Home')])).toEqual(['en', 'Home']);
		});
		expect(language()).toBe('en');
	});

	test('withLanguage takes an unknown tag for the one language of the application', () => {
		install(german);
		expect(withLanguage('fr', () => [language(), t('Home')])).toEqual(['de', 'Start']);
	});

	test('withLanguage gives English in an application of one language, and keeps the request', () => {
		install(german);
		runWithRequestMeta({ ipAddress: '10.0.0.1', userAgent: null }, () => {
			withLanguage('en', () => {
				expect(language()).toBe('en');
				expect(currentRequestMeta().ipAddress).toBe('10.0.0.1');
			});
			expect(language()).toBe('de');
		});
	});

	test('an en file rewords the English texts', () => {
		const english = { tag: 'en', messages: { Home: 'Start page' } };

		setLanguages({ files: [german, english], vary: [] });
		expect(t('Home')).toBe('Start page');
		expect(withLanguage('fr', () => t('Home'))).toBe('Start page');
		expect(requestLanguage(request, true)).toBe(english);
		expect(requestLanguage(request)).toBeUndefined();
	});

	test('a SCIM request is English, and another is chosen by the boot', () => {
		setLanguages({ files: [german], choose: () => german, vary: [] });
		expect(requestLanguage(request)).toBe(german);
		expect(requestLanguage(request, true)).toMatchObject({ tag: 'en', messages: {} });
	});

	test('withoutRequestLanguage drops the request language, not the rest', () => {
		install(german);
		expect(withoutRequestLanguage(() => language())).toBe('de');
		runWithRequestMeta({ ipAddress: '10.0.0.1', userAgent: null, language: czech }, () => {
			withoutRequestLanguage(() => {
				expect(language()).toBe('de');
				expect(currentRequestMeta().ipAddress).toBe('10.0.0.1');
			});
			expect(language()).toBe('cs');
		});
	});

	test('the next boot replaces the state', () => {
		install(german);
		setLanguages({ files: [czech], fixed: czech, vary: [] });
		expect([language(), t('Home'), languageVary()]).toEqual(['cs', 'Domů', []]);
		setLanguages();
		expect([language(), t('Home')]).toEqual(['en', 'Home']);
	});

	test('metadata rebuilt for another request keeps the language', async () => {
		install();
		const lifecycle = createCsrfLifecycle({});

		const reply = await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, request, language: german },
			() => lifecycle(new Request(request.url), async () => new Response(language())),
		);

		expect(await reply.text()).toBe('de');
	});
});

describe('fieldTexts', () => {
	useMarkedLanguage();

	test('looks up the strings and string lists of a plain object', () => {
		const nested = { Home: 'Home' };

		expect(fieldTexts({ a: 'Home', b: ['Home', 3], c: nested, d: 4 })).toEqual({
			a: '[[Home]]',
			b: ['[[Home]]', 3],
			c: nested,
			d: 4,
		});
		expect(fieldTexts(Object.assign(Object.create(null), { a: 'Home' }))).toEqual({
			a: '[[Home]]',
		});
	});

	test('returns anything else unchanged', () => {
		for (const details of [undefined, null, 'Home', ['Home'], new Map([['a', 'Home']])]) {
			expect(fieldTexts(details)).toBe(details);
		}
	});
});

describe('the test language', () => {
	useMarkedLanguage();

	test('marks each text, shows a second lookup and marks field names apart', () => {
		expectMarked(t('Not Found'));
		expect(t(t('Not Found'))).toBe('[[[[Not Found]]]]');
		expect(t('email')).toBe('<<email>>');
		expect(language()).toBe('de');
		expectMarked(frameworkText('":field" is required.', { field: t('email') }));
		for (const text of FRAMEWORK_TEXTS) {
			expect(markedLanguage.messages[text]).toContain(text);
		}
	});

	test('knows the field names of the account forms', () => {
		for (const name of ['name', 'email', 'password', 'current_password', 'code', 'mfa_code']) {
			expect(t(name)).toBe(`<<${name}>>`);
		}
	});

	test('the catalogue names no text twice', () => {
		expect(new Set(FRAMEWORK_TEXTS).size).toBe(FRAMEWORK_TEXTS.length);
	});
});
