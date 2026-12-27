import { describe, expect, test } from 'bun:test';

import { setLanguages, withLanguage } from '#core/language/language';
import { Mailer } from '#core/mail/mailer';
import {
	markdownToHtml,
	renderMarkdownMail,
	stripMarkdown,
	wrapMarkdownMailLayout,
} from '#core/mail/markdownMail';
import { buildMarkdownMailMessage, sendMarkdownMail } from '#core/mail/markdownMailable';

describe('markdown mail', () => {
	test('markdownToHtml converts headings and links', () => {
		const html = markdownToHtml('# Hello\n\nVisit [GetStrata](https://getstrata.com).');

		expect(html).toContain('<h1>Hello</h1>');
		expect(html).toContain('<a href="https://getstrata.com">GetStrata</a>');
	});

	test('markdownToHtml keeps query strings in http links', () => {
		const html = markdownToHtml(
			'Reset [here](https://strata.test/reset-password?email=a%40b.test&token=abc).',
		);

		expect(html).toContain(
			'href="https://strata.test/reset-password?email=a%40b.test&amp;token=abc"',
		);
		expect(html).not.toContain('&amp;amp;');
	});

	test('markdownToHtml keeps only the allowed tags and attributes', () => {
		const html = markdownToHtml(
			'one  \ntwo\n\n---\n\n```ts\nx\n```\n\n~~gone~~ [a](https://a.test "title")',
		);

		expect(html).toBe(
			'<p>one<br />\ntwo</p>\n<hr />\n<pre><code>x\n</code></pre>\n<p>gone <a href="https://a.test">a</a></p>\n',
		);
	});

	test('links keep web and mail addresses alone, and images are dropped', () => {
		const html = markdownToHtml(
			[
				'[js](javascript:alert(1))',
				'[entity](&#106;avascript:alert(1))',
				'[data](data:text/html,x)',
				'[relative](/account)',
				'![remote](https://tracker.test/pixel.png)',
				'[mail](mailto:a@example.test)',
				'[quoted](<https://a.test/?q="x"&n=\'y\'>)',
			].join(' '),
		);

		expect(html).toBe(
			'<p><a>js</a> <a>entity</a> <a>data</a> <a>relative</a>  <a href="mailto:a@example.test">mail</a> <a href="https://a.test/?q=%22x%22&amp;n=&#x27;y&#x27;">quoted</a></p>\n',
		);
	});

	test.each([
		'<div><img src=x onerror=alert(1) //',
		'<iframe src="https://evil.test"',
		'Hello <img src="https://evil.test/a.png"',
		'<!-- <img src=x>',
		'<a href="https://evil.test" title=\'">\'>quotes</a>',
		'<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>',
		'<style>p { display: none }</style>',
	])('HTML in the source stays text: %s', (markdown) => {
		const elements: string[] = [];

		const comments: string[] = [];

		const { html } = renderMarkdownMail(markdown, { footer: 'Footer' });

		new HTMLRewriter()
			.on('.content *', {
				element: (element) => void elements.push(element.tagName),
				comments: (comment) => void comments.push(comment.text),
			})
			.transform(html);

		expect([elements.filter((tag) => tag !== 'p'), comments]).toEqual([[], []]);
		expect(html).toContain('&lt;');
		// The layout around it is whole.
		expect(html).toContain('<div class="footer">');
	});

	test('renderMarkdownMail returns html and plain text', () => {
		const rendered = renderMarkdownMail('## Welcome\n\nThanks for joining.', {
			title: 'Welcome',
			footer: 'GetStrata team',
		});

		expect(rendered.html).toContain('<h2>Welcome</h2>');
		expect(rendered.html).toContain('GetStrata team');
		expect(rendered.text).toContain('Welcome');
		expect(rendered.text).not.toContain('##');
	});

	test('stripMarkdown removes formatting', () => {
		expect(stripMarkdown('**Bold** and `code`')).toBe('Bold and code');
	});

	test('wrapMarkdownMailLayout escapes title', () => {
		const html = wrapMarkdownMailLayout('<p>Body</p>', { title: 'A <script>alert("x")</script>' });

		expect(html).not.toContain('<script>');
		expect(html).toContain('&lt;script&gt;');
	});

	test('a mail shows the title and footer it was given, and no others', () => {
		const bare = wrapMarkdownMailLayout('<p>Body</p>');

		expect(bare).not.toContain('<title>');
		expect(bare).not.toContain('class="header"');
		expect(bare).not.toContain('class="footer"');
		expect(bare).not.toContain('GetStrata');

		const subject = buildMarkdownMailMessage({ to: 'a@b.test', subject: 'Ping', markdown: 'x' });

		expect(subject.html).toContain('<div class="header">Ping</div>');
		expect(subject.html).not.toContain('class="footer"');
	});

	test('the mail is marked with the language it is written in', () => {
		expect(wrapMarkdownMailLayout('')).toContain('<html lang="en">');

		setLanguages({ files: [{ tag: 'de', messages: {} }], vary: [] });

		try {
			expect(withLanguage('de', () => wrapMarkdownMailLayout(''))).toContain('<html lang="de">');
		} finally {
			setLanguages();
		}
	});

	test('buildMarkdownMailMessage includes html and text body', () => {
		const message = buildMarkdownMailMessage({
			to: 'user@example.test',
			subject: 'Welcome',
			markdown: 'Hello **there**',
		});

		expect(message.to).toBe('user@example.test');
		expect(message.subject).toBe('Welcome');
		expect(message.body).toContain('Hello there');
		expect(message.html).toContain('<strong>there</strong>');
	});

	test('sendMarkdownMail delegates to mailer', async () => {
		const sent: Array<{ body: string; html?: string }> = [];

		const mailer = new Mailer(
			new (class {
				send(message: { body: string; html?: string }) {
					sent.push(message);

					return Promise.resolve();
				}
			})(),
		);

		await sendMarkdownMail(mailer, {
			to: 'user@example.test',
			subject: 'Ping',
			markdown: 'Ping body',
		});

		expect(sent).toHaveLength(1);
		expect(sent[0]?.html).toContain('Ping body');
	});
});
