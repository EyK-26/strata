import { describe, expect, test } from 'bun:test';

import { assertEtaHtmlSource } from '@getstrata/core/view/assertEtaHtmlSource';

const pugError = (kind: string, line: string) =>
	`Eta view "page" contains Pug-like markup (${kind}: ${line}). Eta views must be HTML + <% %> tags, not Pug.`;

describe('assertEtaHtmlSource', () => {
	test('names each Pug shorthand kind it rejects', () => {
		for (const [line, kind] of [
			['| plain piped text', 'piped text'],
			['div.card#main', 'class/id shorthand'],
			['a href="/home" Home', 'attribute shorthand'],
			['button.primary type="submit"', 'class/id shorthand'],
			['p Hello there', 'tag shorthand'],
			['ul', 'tag shorthand'],
			['li> a', 'tag shorthand'],
		] as const) {
			expect(() => assertEtaHtmlSource('page', `<main>\n  ${line}\n</main>`)).toThrow(
				pugError(kind, line),
			);
		}
	});

	test('accepts HTML, Eta tags and prose that only looks like tags', () => {
		expect(() =>
			assertEtaHtmlSource(
				'page',
				[
					'<section>',
					'<% if (it.user) { %>',
					'Hello <%= it.user.name %>',
					'paragraph text without a tag name',
					'custom-element value',
					'</section>',
					'',
				].join('\r\n'),
			),
		).not.toThrow();
	});

	test('skips multi-line script, style and comment blocks until they close', () => {
		const source = [
			'<script>',
			'p = document.querySelector("p")',
			'</script>',
			'<style>',
			'p { color: red }',
			'</style>',
			'<!--',
			'p commented out',
			'-->',
			'<p>after</p>',
		].join('\n');

		expect(() => assertEtaHtmlSource('page', source)).not.toThrow();
	});

	test('resumes checking after a block closes', () => {
		expect(() =>
			assertEtaHtmlSource('page', ['<style>', 'b { }', '</style>', 'p Visible'].join('\n')),
		).toThrow(pugError('tag shorthand', 'p Visible'));
		expect(() =>
			assertEtaHtmlSource(
				'page',
				['<!-- one-line -->', '<script></script>', 'p Visible'].join('\n'),
			),
		).toThrow(pugError('tag shorthand', 'p Visible'));
	});
});
